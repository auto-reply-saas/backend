import { connectDatabase, disconnectDatabase } from './config/db';
import { disconnectRedis } from './config/redis';
import { logger } from './utils/logger';
import { startAiReplyRecovery } from './workers/ai-reply.recovery';
import { createAiReplyWorker } from './workers/ai-reply.worker';
import { createInboundWorker } from './workers/inbound.worker';
import { createKbIngestWorker } from './workers/kb-ingest.worker';
import { createLeadExtractWorker } from './workers/lead-extract.worker';
import { createOutboundWorker, drainLateOutboundReceipts } from './workers/outbound.worker';
import { startOutboundRecovery } from './workers/outbound.recovery';
import { createChannelLifecycleWorker, startChannelLifecycleRecovery } from './workers/channel-lifecycle.worker';
import { closeQueues } from './workers/queues';

async function bootstrapWorkers(): Promise<void> {
  await connectDatabase();

  const inboundWorker = createInboundWorker();
  const aiReplyWorker = createAiReplyWorker();
  const outboundWorker = createOutboundWorker();
  const kbIngestWorker = createKbIngestWorker();
  const leadExtractWorker = createLeadExtractWorker();
  const channelLifecycleWorker = createChannelLifecycleWorker();
  const stopChannelLifecycleRecovery = startChannelLifecycleRecovery();
  const stopOutboundRecovery = startOutboundRecovery();
  const stopAiReplyRecovery = startAiReplyRecovery();

  const workers = [
    inboundWorker,
    aiReplyWorker,
    outboundWorker,
    kbIngestWorker,
    leadExtractWorker,
    channelLifecycleWorker,
  ];
  logger.info(
    { queues: workers.map((w) => w.name) },
    'All BullMQ background workers started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down BullMQ workers gracefully');
    await Promise.allSettled([stopOutboundRecovery(), stopAiReplyRecovery(), stopChannelLifecycleRecovery()]);
    await Promise.allSettled(workers.map((w) => w.close()));
    await drainLateOutboundReceipts();
    await closeQueues();
    await disconnectRedis();
    await disconnectDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrapWorkers().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting BullMQ workers');
  process.exit(1);
});
