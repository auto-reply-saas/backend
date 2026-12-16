import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { prisma } from '../config/db';
import { createRedisConnection, redis } from '../config/redis';
import { channelsService } from '../modules/channels/channels.service';
import { emitToConversation } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { QUEUE_NAMES, type OutboundJobData } from './queues';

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

  const acquired = await redis.set(lockKey, '1', 'EX', OUTBOUND_LOCK_TTL_SECONDS, 'NX');
  if (acquired !== 'OK') {
    log.debug({ workspaceId, messageId }, 'Outbound message already locked by another worker; skipping');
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
          },
        },
      },
    });

    if (!message) {
      log.warn({ workspaceId, messageId }, 'Outbound message not found; skipping');
      return;
    }

    // Durable DB idempotency guard
    if (
      message.deliveryStatus === 'SENT' ||
      message.deliveryStatus === 'DELIVERED' ||
      Boolean(message.externalMessageId)
    ) {
      log.debug(
        { workspaceId, messageId, deliveryStatus: message.deliveryStatus },
        'Outbound message already sent; skipping duplicate send',
      );
      return;
    }

    // Durable Redis idempotency guard (handles DB failure right after provider send)
    const cachedSentRaw = await redis.get(sentKey);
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

    const { channel, contact } = message.conversation;
    const adapter = adapterRegistry.getAdapter(channel.type, channel.provider);
    const context = channelsService.toAdapterContext(channel);

    try {
      const metadata =
        message.metadata && typeof message.metadata === 'object'
          ? (message.metadata as Record<string, unknown>)
          : {};

      const result = await adapter.sendMessage(
        {
          conversationId,
          recipientExternalId: contact.externalId,
          contentType: message.contentType,
          text: message.body,
          mediaUrl: message.mediaUrl ?? undefined,
          mediaMimeType: message.mediaMimeType ?? undefined,
          mediaFilename:
            typeof metadata.filename === 'string' ? metadata.filename : undefined,
          metadata,
        },
        context,
      );

      // Persist durable sent-state in Redis immediately before DB write so a DB failure never causes duplicate provider sends
      if (result.delivered || result.externalMessageId) {
        const sentPayload: CachedOutboundSent = {
          externalMessageId: result.externalMessageId,
          delivered: result.delivered,
        };
        await redis.set(sentKey, JSON.stringify(sentPayload), 'EX', OUTBOUND_SENT_TTL_SECONDS);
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
      // Only mark FAILED if provider did not already succeed
      const alreadySent = await redis.get(sentKey);
      if (!alreadySent) {
        const updated = await prisma.message.update({
          where: { id: message.id },
          data: { deliveryStatus: 'FAILED' },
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
