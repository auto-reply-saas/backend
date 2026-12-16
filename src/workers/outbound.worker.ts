import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { OutboundProviderError } from '../adapters/types';
import { prisma } from '../config/db';
import { createRedisConnection, redis } from '../config/redis';
import { channelsService } from '../modules/channels/channels.service';
import { hasLinkedAiHandoffAck, isAiOutboundAllowed } from '../ai/ai-handoff-ack';
import { emitToConversation } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { withOutboundDeadline } from './outbound-publication';
import {
  decodeOutboundReceipt, OUTBOUND_CLAIM_MS, OUTBOUND_MAX_ATTEMPTS,
  OUTBOUND_RECEIPT_TTL_SECONDS, reconcileOutboundAt, retryOutboundAt, validProviderId,
  type OutboundReceipt, whatsappDeliveryKey,
} from './outbound-state';
import { BULLMQ_PREFIX, QUEUE_NAMES, type OutboundJobData } from './queues';

const log = createLogger({ module: 'outbound-worker' });
const RECEIPT_CACHE_TIMEOUT_MS = 600;
const PROVIDER_DEADLINE_MS = 35_000;
const outboundInclude = {
  conversation: { include: { channel: true, contact: true, workspace: {
    select: { id: true, operationMode: true, aiEnabled: true },
  } } },
} satisfies Prisma.MessageInclude;

const outboundScope = (data: OutboundJobData) => ({
  id: data.messageId, workspaceId: data.workspaceId, conversationId: data.conversationId,
  senderType: { in: ['AI', 'AGENT'] as ('AI' | 'AGENT')[] },
  conversation: { is: { workspaceId: data.workspaceId, workspace: { is: { id: data.workspaceId } },
    channel: { is: { workspaceId: data.workspaceId } },
    contact: { is: { workspaceId: data.workspaceId } },
  } },
});

function loadMessage(data: OutboundJobData) {
  return prisma.message.findFirst({ where: outboundScope(data), include: outboundInclude });
}
type OutboundRow = NonNullable<Awaited<ReturnType<typeof loadMessage>>>;

function matchState(row: OutboundRow): Prisma.MessageWhereInput {
  return {
    id: row.id, workspaceId: row.workspaceId, conversationId: row.conversationId,
    deliveryStatus: row.deliveryStatus, externalMessageId: null,
    outboundAttemptCount: row.outboundAttemptCount, outboundClaimId: row.outboundClaimId,
    outboundClaimExpiresAt: row.outboundClaimExpiresAt,
    outboundSubmitStartedAt: row.outboundSubmitStartedAt, outboundNextAttemptAt: row.outboundNextAttemptAt,
  };
}

async function notify(data: OutboundJobData): Promise<void> {
  try {
    await withOutboundDeadline(async () => {
      const row = await prisma.message.findFirst({ where: outboundScope(data), omit: {
        outboundReceipt: true, outboundClaimId: true, outboundClaimExpiresAt: true,
        outboundSubmitStartedAt: true, outboundNextAttemptAt: true,
      } });
      if (row) await emitToConversation(data.workspaceId, data.conversationId, 'message:updated', { message: row });
    }, 1_500);
  } catch {
    // Notification failures must not turn an accepted provider request into a retry.
    log.warn({ messageId: data.messageId }, 'Outbound status notification unavailable');
  }
}

async function findReceipt(row: OutboundRow, key: string): Promise<OutboundReceipt | null> {
  const durable = decodeOutboundReceipt(row.outboundReceipt, row);
  if (durable) return durable;
  try {
    const raw = await withOutboundDeadline(() => redis.get(key), RECEIPT_CACHE_TIMEOUT_MS);
    return decodeOutboundReceipt(raw, row);
  } catch {
    return null;
  }
}

function whatsappAccount(row: OutboundRow): string | null {
  const channel = row.conversation.channel;
  if (channel.type !== 'WHATSAPP' || channel.provider !== 'NATIVE' || !channel.externalAccountId) return null;
  try {
    const { config } = channelsService.toAdapterContext(channel);
    const configured = config.phoneNumberId;
    return typeof configured !== 'string' || !configured || configured === channel.externalAccountId
      ? channel.externalAccountId : null;
  } catch {
    return null;
  }
}

async function hasWhatsAppDelivery(account: string, externalMessageId: string): Promise<boolean> {
  return await withOutboundDeadline(() => redis.get(whatsappDeliveryKey(account, externalMessageId)),
    RECEIPT_CACHE_TIMEOUT_MS).catch(() => null) === '1';
}

async function reconcileAcceptedWhatsApp(
  data: OutboundJobData, account: string, receipt: OutboundReceipt, observedAt: Date,
): Promise<void> {
  const delivered = await hasWhatsAppDelivery(account, receipt.externalMessageId);
  const changed = await prisma.message.updateMany({
    where: { ...outboundScope(data), deliveryStatus: 'SENT', externalMessageId: receipt.externalMessageId,
      outboundClaimId: receipt.claimId },
    data: delivered ? {
      deliveryStatus: 'DELIVERED', outboundReceipt: { ...receipt, status: 'DELIVERED' }, outboundNextAttemptAt: null,
    } : { outboundNextAttemptAt: reconcileOutboundAt(new Date(), observedAt) },
  });
  if (delivered && changed.count) await notify(data);
}

async function finalizeReceipt(
  data: OutboundJobData, receipt: OutboundReceipt, row: OutboundRow, observedAt: Date,
): Promise<void> {
  const account = receipt.status === 'SENT' ? whatsappAccount(row) : null;
  if (account && await hasWhatsAppDelivery(account, receipt.externalMessageId)) {
    receipt = { ...receipt, status: 'DELIVERED' };
  }
  const changed = await prisma.message.updateMany({
    where: {
      ...outboundScope(data), externalMessageId: null, outboundClaimId: receipt.claimId,
      OR: [{ deliveryStatus: { in: ['DISPATCHING', 'UNCERTAIN'] } },
        ...(receipt.claimId === null ? [{ deliveryStatus: 'PENDING' as const, outboundAttemptCount: 0 }] : [])],
    },
    data: {
      deliveryStatus: receipt.status, externalMessageId: receipt.externalMessageId,
      outboundReceipt: { ...receipt }, outboundFailureCode: null,
      outboundNextAttemptAt: account && receipt.status === 'SENT' ? reconcileOutboundAt(new Date(), observedAt) : null,
      outboundClaimExpiresAt: null,
    },
  });
  if (changed.count) await notify(data);
  // The callback can land between the first cache read and the acceptance
  // write. Recheck now; if that recheck fails, the persisted due time survives.
  if (account && receipt.status === 'SENT') {
    await reconcileAcceptedWhatsApp(data, account, receipt, observedAt);
  }
}

async function persistProviderAcceptance(
  data: OutboundJobData, receipt: OutboundReceipt, row: OutboundRow, observedAt: Date,
): Promise<void> {
  try {
    await finalizeReceipt(data, receipt, row, observedAt);
  } catch (err) {
    await withOutboundDeadline(() => redis.set('outbound:sent:' + row.id, JSON.stringify(receipt),
      'EX', OUTBOUND_RECEIPT_TTL_SECONDS), RECEIPT_CACHE_TIMEOUT_MS).catch(() => undefined);
    throw err;
  }
}

const lateReceipts = new Set<Promise<void>>();
function retainLateReceipt(
  request: Promise<OutboundReceipt>, settle: (receipt: OutboundReceipt) => Promise<void>, messageId: string,
): void {
  const task = request.then(settle, () => undefined).catch(() => {
    log.warn({ messageId }, 'Late provider receipt persistence unavailable');
  }).finally(() => { clearTimeout(trackingExpiry); lateReceipts.delete(task); });
  // Do not keep an indefinitely stuck adapter rooted in the shutdown tracker.
  // The observer still handles any later positive result while the process lives.
  const trackingExpiry = setTimeout(() => { lateReceipts.delete(task); }, 300_000);
  trackingExpiry.unref();
  lateReceipts.add(task);
}

export async function drainLateOutboundReceipts(): Promise<void> {
  await withOutboundDeadline(() => Promise.allSettled([...lateReceipts]), 5_000).catch(() => {
    log.warn('Stopped waiting for outstanding provider receipts');
  });
}

async function changeUnsubmitted(
  data: OutboundJobData, claimId: string, update: Prisma.MessageUpdateManyMutationInput,
  relativeCondition?: Prisma.MessageWhereInput,
): Promise<void> {
  const changed = await prisma.message.updateMany({
    where: {
      ...outboundScope(data), deliveryStatus: 'DISPATCHING', outboundClaimId: claimId,
      outboundSubmitStartedAt: null, externalMessageId: null,
      ...(relativeCondition ? { AND: [relativeCondition] } : {}),
    },
    data: { ...update, outboundClaimId: null, outboundClaimExpiresAt: null },
  });
  if (changed.count) await notify(data);
}

export async function processOutboundJob(
  job: Pick<Job<OutboundJobData>, 'data'>, options: { providerDeadlineMs?: number } = {},
): Promise<void> {
  const data = job.data;
  const row = await loadMessage(data);
  if (!row) return;
  const now = new Date();
  if (row.deliveryStatus === 'SENT' && validProviderId(row.externalMessageId) &&
      row.outboundNextAttemptAt && row.outboundNextAttemptAt <= now) {
    const account = whatsappAccount(row);
    if (account) await reconcileAcceptedWhatsApp(data, account, {
      version: 1, messageId: row.id, workspaceId: row.workspaceId, conversationId: row.conversationId,
      claimId: row.outboundClaimId, status: 'SENT', externalMessageId: row.externalMessageId,
    }, row.outboundSubmitStartedAt ?? row.createdAt);
    else await prisma.message.updateMany({
      where: { ...outboundScope(data), deliveryStatus: 'SENT', externalMessageId: row.externalMessageId,
        outboundClaimId: row.outboundClaimId, outboundNextAttemptAt: row.outboundNextAttemptAt },
      data: { outboundNextAttemptAt: null },
    });
    return;
  }
  if (row.externalMessageId ||
      (row.deliveryStatus !== 'PENDING' && row.deliveryStatus !== 'DISPATCHING' && row.deliveryStatus !== 'UNCERTAIN')) return;
  const sentKey = 'outbound:sent:' + row.id;
  if (row.deliveryStatus === 'DISPATCHING' || row.deliveryStatus === 'UNCERTAIN') {
    const receipt = await findReceipt(row, sentKey);
    if (receipt) {
      await finalizeReceipt(data, receipt, row, row.outboundSubmitStartedAt ?? row.createdAt);
      return;
    }
    const observationStart = row.outboundSubmitStartedAt ?? row.createdAt;
    if (row.deliveryStatus === 'UNCERTAIN') {
      if (row.outboundNextAttemptAt && row.outboundNextAttemptAt <= now) {
        await prisma.message.updateMany({
          where: { ...outboundScope(data), ...matchState(row) },
          data: { outboundNextAttemptAt: reconcileOutboundAt(now, observationStart) },
        });
      }
      return;
    }
    if (row.outboundClaimExpiresAt && row.outboundClaimExpiresAt > now) return;

    // Legacy DISPATCHING rows have no claim/submission evidence. Treat them
    // as unsafe to resend, even if the Redis receipt is missing or expired.
    if (!row.outboundClaimId || row.outboundSubmitStartedAt) {
      const changed = await prisma.message.updateMany({
        where: { ...outboundScope(data), ...matchState(row) },
        data: { deliveryStatus: 'UNCERTAIN', outboundClaimExpiresAt: null,
          outboundNextAttemptAt: reconcileOutboundAt(now, observationStart),
          outboundFailureCode: row.outboundClaimId ? 'SUBMISSION_INTERRUPTED' : 'LEGACY_DISPATCH_UNKNOWN',
        },
      });
      if (changed.count) await notify(data);
      return;
    }
  } else {
    if (row.outboundNextAttemptAt && row.outboundNextAttemptAt > now) return;
    if (row.outboundAttemptCount === 0 && row.outboundClaimId === null) {
      const receipt = await findReceipt(row, sentKey);
      if (receipt) { await finalizeReceipt(data, receipt, row, row.outboundSubmitStartedAt ?? row.createdAt); return; }
    }
  }

  const claimId = randomUUID();
  const claim = await prisma.message.updateMany({
    where: { ...outboundScope(data), ...matchState(row) },
    data: {
      deliveryStatus: 'DISPATCHING', outboundClaimId: claimId,
      outboundClaimExpiresAt: new Date(now.getTime() + OUTBOUND_CLAIM_MS),
      outboundSubmitStartedAt: null, outboundNextAttemptAt: null, outboundFailureCode: null,
    },
  });
  if (!claim.count) return;

  // Re-read the relationships, eligibility and mode after acquiring the
  // durable claim. The submission write repeats these facts conditionally.
  const current = await loadMessage(data);
  if (!current || current.deliveryStatus !== 'DISPATCHING' || current.outboundClaimId !== claimId) return;
  const { conversation } = current;
  const { channel, contact, workspace } = conversation;
  const modeMatch = current.senderType === 'AI' ? {
    aiPaused: conversation.aiPaused, modeOverride: conversation.modeOverride, status: conversation.status,
    workspace: { is: { id: workspace.id, aiEnabled: workspace.aiEnabled, operationMode: workspace.operationMode } },
  } : {};
  const channelMatch = (isActive: boolean): Prisma.MessageWhereInput => ({
    conversation: { is: {
      workspaceId: data.workspaceId, channelId: channel.id,
      channel: { is: { workspaceId: data.workspaceId, isActive } }, ...modeMatch,
    } },
  });
  if (!channel.isActive) {
    await changeUnsubmitted(data, claimId, {
      deliveryStatus: 'CANCELLED', outboundFailureCode: 'CHANNEL_DISABLED',
    }, { conversation: { is: { channelId: channel.id, channel: { is: { isActive: false } } } } });
    return;
  }
  if (current.senderType === 'AI' && !isAiOutboundAllowed(current, workspace, conversation)) {
    const reason = hasLinkedAiHandoffAck(current) ? 'HANDOFF_CONTEXT_CHANGED' : 'NORMAL_MODE_ACTIVE';
    const metadata = current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
      ? current.metadata : {};
    await changeUnsubmitted(data, claimId, {
      deliveryStatus: 'CANCELLED', outboundFailureCode: reason,
      metadata: { ...metadata, cancelledReason: reason, cancelledAt: new Date().toISOString() },
    }, channelMatch(true));
    return;
  }
  if (current.outboundAttemptCount >= OUTBOUND_MAX_ATTEMPTS) {
    await changeUnsubmitted(data, claimId, { deliveryStatus: 'FAILED', outboundFailureCode: 'RETRY_EXHAUSTED' });
    return;
  }

  if (current.contentType === "TEXT" ? !current.body.trim() : !current.mediaUrl?.trim()) {
    await changeUnsubmitted(data, claimId, { deliveryStatus: "FAILED", outboundFailureCode: "UNSUPPORTED_OR_EMPTY_CONTENT" });
    return;
  }
  const config = (() => {
    try { return { adapter: adapterRegistry.getAdapter(channel.type, channel.provider),
      context: channelsService.toAdapterContext(channel) }; }
    catch { return null; }
  })();
  if (!config) {
    await changeUnsubmitted(data, claimId, { deliveryStatus: 'FAILED', outboundFailureCode: 'INVALID_CHANNEL_CONFIG' });
    return;
  }

  const submittedAt = new Date();
  const began = await prisma.message.updateMany({
    where: {
      ...outboundScope(data), deliveryStatus: 'DISPATCHING', outboundClaimId: claimId,
      outboundClaimExpiresAt: { gt: submittedAt }, outboundSubmitStartedAt: null, externalMessageId: null,
      AND: [channelMatch(true), { conversation: { is: { channel: { is: {
        provider: channel.provider, type: channel.type, externalAccountId: channel.externalAccountId,
        encryptedConfig: channel.encryptedConfig,
      } } } } }],
    },
    data: { outboundSubmitStartedAt: submittedAt, outboundAttemptCount: { increment: 1 } },
  });
  if (!began.count) {
    // The channel/mode changed before submission, or our claim expired. No
    // provider request was made. Only the owner of the untouched claim can release it.
    await changeUnsubmitted(data, claimId, { deliveryStatus: 'PENDING' });
    return;
  }

  const metadata = current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
    ? current.metadata : {};
  const request = Promise.resolve().then(() => config.adapter.sendMessage({
    conversationId: data.conversationId, recipientExternalId: contact.externalId,
    contentType: current.contentType, text: current.body,
    mediaUrl: current.mediaUrl ?? undefined, mediaMimeType: current.mediaMimeType ?? undefined,
    mediaFilename: typeof metadata.filename === 'string' ? metadata.filename : undefined,
    metadata: { ...metadata, idempotencyKey: current.id },
  }, config.context)).then((result): OutboundReceipt => {
    if ((result.accepted !== true && !result.delivered) || !validProviderId(result.externalMessageId)) {
      throw new OutboundProviderError('UNCERTAIN', 'PROVIDER_RECEIPT_NOT_CONFIRMED');
    }
    return {
      version: 1, messageId: current.id, workspaceId: data.workspaceId, conversationId: data.conversationId,
      claimId, status: result.delivered ? 'DELIVERED' : 'SENT', externalMessageId: result.externalMessageId,
    };
  });
  const timeout = new OutboundProviderError('UNCERTAIN', 'PROVIDER_DEADLINE_EXCEEDED');
  let receipt: OutboundReceipt;
  try {
    receipt = await withOutboundDeadline(() => request, options.providerDeadlineMs ?? PROVIDER_DEADLINE_MS, timeout);
  } catch (err) {
    if (err === timeout) {
      // The request continues beyond our deadline. Observe positive evidence
      // from this very same claim without making another provider request.
      retainLateReceipt(request, (late) => persistProviderAcceptance(data, late, current, submittedAt), current.id);
    }
    const failure = err instanceof OutboundProviderError ? err : null;
    const code = failure && /^[A-Z0-9_]{1,80}$/.test(failure.reasonCode)
      ? failure.reasonCode : 'PROVIDER_OUTCOME_UNKNOWN';
    const attempts = current.outboundAttemptCount + 1;
    const next = failure?.disposition === 'TRANSIENT' ? retryOutboundAt(new Date(), attempts) : null;
    const uncertain = !failure || failure.disposition === 'UNCERTAIN';
    const failureUpdate: Prisma.MessageUpdateManyMutationInput = uncertain
      ? { deliveryStatus: 'UNCERTAIN', outboundClaimExpiresAt: null,
          outboundNextAttemptAt: reconcileOutboundAt(new Date(), submittedAt), outboundFailureCode: code }
      : { deliveryStatus: next ? 'PENDING' : 'FAILED', outboundClaimId: null, outboundClaimExpiresAt: null,
          outboundNextAttemptAt: next, outboundFailureCode: failure.disposition === 'TRANSIENT' && !next
            ? 'RETRY_EXHAUSTED' : code };
    const changed = await prisma.message.updateMany({
      where: {
        ...outboundScope(data), deliveryStatus: 'DISPATCHING', outboundClaimId: claimId, externalMessageId: null,
      },
      data: failureUpdate,
    });
    if (changed.count) await notify(data);
    return;
  }

  await persistProviderAcceptance(data, receipt, current, submittedAt);
}

export function createOutboundWorker(): Worker<OutboundJobData> {
  const connection = createRedisConnection('worker-outbound');
  const worker = new Worker<OutboundJobData>(QUEUE_NAMES.OUTBOUND, (job) => processOutboundJob(job), {
    connection, prefix: BULLMQ_PREFIX, concurrency: 10,
  });
  worker.on('failed', (job) => {
    log.error({ jobId: job?.id, messageId: job?.data.messageId }, 'Outbound job failed; pending claims remain recoverable');
  });
  return worker;
}
