import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { OutboundProviderError } from '../adapters/types';
import { prisma } from '../config/db';
import { createRedisConnection, redis } from '../config/redis';
import { channelsService } from '../modules/channels/channels.service';
import { isConversationAiActive } from '../modules/conversations/conversation-mode';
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

async function finalizeReceipt(data: OutboundJobData, receipt: OutboundReceipt): Promise<void> {
  const changed = await prisma.message.updateMany({
    where: {
      ...outboundScope(data), externalMessageId: null, outboundClaimId: receipt.claimId,
      OR: [{ deliveryStatus: { in: ['DISPATCHING', 'UNCERTAIN'] } },
        ...(receipt.claimId === null ? [{ deliveryStatus: 'PENDING' as const, outboundAttemptCount: 0 }] : [])],
    },
    data: {
      deliveryStatus: receipt.status, externalMessageId: receipt.externalMessageId,
      outboundReceipt: { ...receipt }, outboundFailureCode: null, outboundNextAttemptAt: null,
      outboundClaimExpiresAt: null,
    },
  });
  if (changed.count) await notify(data);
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

export async function processOutboundJob(job: Pick<Job<OutboundJobData>, 'data'>): Promise<void> {
  const data = job.data;
  const row = await loadMessage(data);
  if (!row || row.externalMessageId ||
      (row.deliveryStatus !== 'PENDING' && row.deliveryStatus !== 'DISPATCHING' && row.deliveryStatus !== 'UNCERTAIN')) return;
  const sentKey = 'outbound:sent:' + row.id;
  const now = new Date();
  if (row.deliveryStatus === 'DISPATCHING' || row.deliveryStatus === 'UNCERTAIN') {
    const receipt = await findReceipt(row, sentKey);
    if (receipt) {
      await finalizeReceipt(data, receipt);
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
      if (receipt) { await finalizeReceipt(data, receipt); return; }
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
    aiPaused: conversation.aiPaused, modeOverride: conversation.modeOverride,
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
  if (current.senderType === 'AI' && !isConversationAiActive(workspace, conversation)) {
    const metadata = current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
      ? current.metadata : {};
    await changeUnsubmitted(data, claimId, {
      deliveryStatus: 'CANCELLED', outboundFailureCode: 'NORMAL_MODE_ACTIVE',
      metadata: { ...metadata, cancelledReason: 'NORMAL_MODE_ACTIVE', cancelledAt: new Date().toISOString() },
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

  let receipt: OutboundReceipt;
  try {
    const metadata = current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
      ? current.metadata : {};
    const result = await withOutboundDeadline(() => config.adapter.sendMessage({
      conversationId: data.conversationId, recipientExternalId: contact.externalId,
      contentType: current.contentType, text: current.body,
      mediaUrl: current.mediaUrl ?? undefined, mediaMimeType: current.mediaMimeType ?? undefined,
      mediaFilename: typeof metadata.filename === 'string' ? metadata.filename : undefined,
      metadata: { ...metadata, idempotencyKey: current.id },
    }, config.context), PROVIDER_DEADLINE_MS);
    if ((result.accepted !== true && !result.delivered) || !validProviderId(result.externalMessageId)) {
      throw new OutboundProviderError('UNCERTAIN', 'PROVIDER_RECEIPT_NOT_CONFIRMED');
    }
    receipt = {
      version: 1, messageId: current.id, workspaceId: data.workspaceId, conversationId: data.conversationId,
      claimId, status: result.delivered ? 'DELIVERED' : 'SENT', externalMessageId: result.externalMessageId,
    };
  } catch (err) {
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

  try {
    await finalizeReceipt(data, receipt);
    // A signed native WhatsApp callback may have reached us before SQL recorded the WAMID.
    const phoneNumberId = typeof config.context.config.phoneNumberId === 'string'
      ? config.context.config.phoneNumberId : channel.externalAccountId;
    if (receipt.status === 'SENT' && channel.type === 'WHATSAPP' && channel.provider === 'NATIVE' &&
        phoneNumberId && phoneNumberId === channel.externalAccountId) {
      const delivered = await withOutboundDeadline(() => redis.get(whatsappDeliveryKey(phoneNumberId, receipt.externalMessageId)),
        RECEIPT_CACHE_TIMEOUT_MS).catch(() => null);
      if (delivered === '1') {
        const changed = await prisma.message.updateMany({
          where: { ...outboundScope(data), deliveryStatus: 'SENT', externalMessageId: receipt.externalMessageId,
            outboundClaimId: claimId },
          data: { deliveryStatus: 'DELIVERED' },
        });
        if (changed.count) await notify(data);
      }
    }
  } catch (err) {
    // The provider already accepted. A bounded short-lived backup can bridge
    // a database outage; absence of the backup never permits a resend.
    await withOutboundDeadline(() => redis.set(sentKey, JSON.stringify(receipt), 'EX', OUTBOUND_RECEIPT_TTL_SECONDS),
      RECEIPT_CACHE_TIMEOUT_MS).catch(() => undefined);
    throw err;
  }
}

export function createOutboundWorker(): Worker<OutboundJobData> {
  const connection = createRedisConnection('worker-outbound');
  const worker = new Worker<OutboundJobData>(QUEUE_NAMES.OUTBOUND, processOutboundJob, {
    connection, prefix: BULLMQ_PREFIX, concurrency: 10,
  });
  worker.on('failed', (job) => {
    log.error({ jobId: job?.id, messageId: job?.data.messageId }, 'Outbound job failed; pending claims remain recoverable');
  });
  return worker;
}
