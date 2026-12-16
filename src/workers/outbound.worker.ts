import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { prisma } from '../config/db';
import { createRedisConnection } from '../config/redis';
import { channelsService } from '../modules/channels/channels.service';
import { emitToConversation } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { QUEUE_NAMES, type OutboundJobData } from './queues';

const log = createLogger({ module: 'outbound-worker' });

async function processOutboundJob(job: Job<OutboundJobData>): Promise<void> {
  const { workspaceId, conversationId, messageId } = job.data;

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
    const updated = await prisma.message.update({
      where: { id: message.id },
      data: { deliveryStatus: 'FAILED' },
    });

    await emitToConversation(workspaceId, conversationId, 'message:updated', {
      message: updated,
    });
    throw err;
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
