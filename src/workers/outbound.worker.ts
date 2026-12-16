import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { prisma } from '../config/db';
import { createRedisConnection, redis } from '../config/redis';
import { channelsService } from '../modules/channels/channels.service';
import { isConversationAiActive } from '../modules/conversations/conversation-mode';
import { emitToConversation } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { BULLMQ_PREFIX, QUEUE_NAMES, type OutboundJobData } from './queues';

const log = createLogger({ module: 'outbound-worker' });
const OUTBOUND_LOCK_TTL_SECONDS = 60;
const OUTBOUND_SENT_TTL_SECONDS = 86_400;

interface CachedOutboundSent {
  externalMessageId?: string;
  delivered: boolean;
}

export async function processOutboundJob(
  job: Pick<Job<OutboundJobData>, 'data'>,
): Promise<void> {
  const { workspaceId, conversationId, messageId } = job.data;

  const lockKey = `outbound:lock:${messageId}`;
  const sentKey = `outbound:sent:${messageId}`;

  const acquired = await redis
    .set(lockKey, '1', 'EX', OUTBOUND_LOCK_TTL_SECONDS, 'NX')
    .catch(() => 'OK');
  if (acquired !== 'OK') {
    log.debug(
      { workspaceId, messageId },
      'Outbound message already locked by another worker; skipping',
    );
    return;
  }

  try {
    const message = await prisma.message.findFirst({
      where: { id: messageId, workspaceId, conversationId },
      include: {
        conversation: {
          include: {
            channel: true,
            contact: true,
            workspace: {
              select: {
                id: true,
                operationMode: true,
                aiEnabled: true,
              },
            },
          },
        },
      },
    });

    if (!message) {
      log.warn({ workspaceId, messageId }, 'Outbound message not found; skipping');
      return;
    }

    // Durable DB idempotency & in-flight dispatch guard
    if (
      message.deliveryStatus === 'SENT' ||
      message.deliveryStatus === 'DELIVERED' ||
      message.deliveryStatus === 'CANCELLED' ||
      Boolean(message.externalMessageId)
    ) {
      log.debug(
        { workspaceId, messageId, deliveryStatus: message.deliveryStatus },
        'Outbound message already finalized; skipping duplicate send',
      );
      return;
    }

    if (message.deliveryStatus === 'DISPATCHING') {
      log.warn(
        { workspaceId, messageId },
        'Outbound message is already DISPATCHING (possible in-flight or uncertain timeout); refusing to duplicate-send',
      );
      return;
    }

    // Durable Redis idempotency guard (handles DB failure right after provider send)
    const cachedSentRaw = await redis.get(sentKey).catch(() => null);
    if (cachedSentRaw) {
      const cached = JSON.parse(cachedSentRaw) as CachedOutboundSent;
      log.info(
        { workspaceId, messageId },
        'Outbound message already delivered in prior attempt; syncing DB without re-sending',
      );
      const synced = await prisma.message.update({
        where: { id: message.id },
        data: {
          externalMessageId: cached.externalMessageId,
          deliveryStatus: cached.delivered ? 'SENT' : 'FAILED',
        },
      });
      await emitToConversation(workspaceId, conversationId, 'message:updated', {
        message: synced,
      });
      return;
    }

    const existingMetadata =
      message.metadata && typeof message.metadata === 'object'
        ? (message.metadata as Record<string, unknown>)
        : {};

    // Re-verify effective AI mode immediately before sending queued AI replies
    if (
      message.senderType === 'AI' &&
      !isConversationAiActive(message.conversation.workspace, message.conversation)
    ) {
      log.info(
        { workspaceId, conversationId, messageId },
        'Cancelling queued AI outbound message because conversation/workspace is now in Normal Mode',
      );
      const cancelled = await prisma.message.update({
        where: { id: message.id },
        data: {
          deliveryStatus: 'CANCELLED',
          metadata: {
            ...existingMetadata,
            cancelledReason: 'NORMAL_MODE_ACTIVE',
            cancelledAt: new Date().toISOString(),
          },
        },
      });
      await emitToConversation(workspaceId, conversationId, 'message:updated', {
        message: cancelled,
      });
      return;
    }

    // Durable DB claim BEFORE calling external provider: prevents duplicate sends on lock expiry, Redis write failure, or timeout retries
    const claimed = await prisma.message.updateMany({
      where: {
        id: message.id,
        deliveryStatus: 'PENDING',
        externalMessageId: null,
      },
      data: {
        deliveryStatus: 'DISPATCHING',
      },
    });

    if (claimed.count === 0) {
      log.debug(
        { workspaceId, messageId },
        'Outbound message was claimed concurrently; skipping duplicate send',
      );
      return;
    }

    const { channel, contact } = message.conversation;
    const adapter = adapterRegistry.getAdapter(channel.type, channel.provider);
    const context = channelsService.toAdapterContext(channel);

    try {
      const result = await adapter.sendMessage(
        {
          conversationId,
          recipientExternalId: contact.externalId,
          contentType: message.contentType,
          text: message.body,
          mediaUrl: message.mediaUrl ?? undefined,
          mediaMimeType: message.mediaMimeType ?? undefined,
          mediaFilename:
            typeof existingMetadata.filename === 'string'
              ? existingMetadata.filename
              : undefined,
          metadata: {
            ...existingMetadata,
            idempotencyKey: message.id,
          },
        },
        context,
      );

      // Best-effort Redis cache immediately after provider response
      if (result.delivered || result.externalMessageId) {
        const sentPayload: CachedOutboundSent = {
          externalMessageId: result.externalMessageId,
          delivered: result.delivered,
        };
        await redis
          .set(sentKey, JSON.stringify(sentPayload), 'EX', OUTBOUND_SENT_TTL_SECONDS)
          .catch((redisErr: unknown) => {
            log.warn(
              { redisErr, workspaceId, messageId },
              'Failed to cache outbound sent state in Redis; DB DISPATCHING state still prevents duplicate sends',
            );
          });
      }

      const updated = await prisma.message.update({
        where: { id: message.id },
        data: {
          externalMessageId: result.externalMessageId,
          deliveryStatus: result.delivered ? 'SENT' : 'FAILED',
        },
      });

      await emitToConversation(workspaceId, conversationId, 'message:updated', {
        message: updated,
      });
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : 'Outbound provider error';
      // Mark FAILED with error metadata; because deliveryStatus is no longer PENDING, retries will not blindly duplicate-send
      const alreadySent = await redis.get(sentKey).catch(() => null);
      if (!alreadySent) {
        const updated = await prisma.message.update({
          where: { id: message.id },
          data: {
            deliveryStatus: 'FAILED',
            metadata: {
              ...existingMetadata,
              dispatchError: errMessage,
              failedAt: new Date().toISOString(),
            },
          },
        });
        await emitToConversation(workspaceId, conversationId, 'message:updated', {
          message: updated,
        });
      }
      throw err;
    }
  } finally {
    await redis.del(lockKey).catch(() => undefined);
  }
}

export function createOutboundWorker(): Worker<OutboundJobData> {
  const connection = createRedisConnection('worker-outbound');
  const worker = new Worker<OutboundJobData>(QUEUE_NAMES.OUTBOUND, processOutboundJob, {
    connection,
    prefix: BULLMQ_PREFIX,
    concurrency: 10,
  });

  worker.on('failed', (job, err) => {
    log.error(
      {
        jobId: job?.id,
        messageId: job?.data.messageId,
        err: err.message,
      },
      'Outbound worker job failed',
    );
  });

  return worker;
}
