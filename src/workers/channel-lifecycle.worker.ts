import { Worker } from 'bullmq';
import { prisma } from '../config/db';
import { createRedisConnection } from '../config/redis';
import { processChannelLifecycle } from '../modules/channels/channel-lifecycle.runner';
import { createLogger } from '../utils/logger';
import { publishChannelLifecycle, withChannelQueueDeadline } from './channel-lifecycle.publication';
import { BULLMQ_PREFIX, channelLifecycleQueue, QUEUE_NAMES, type ChannelLifecycleJobData } from './queues';

const log = createLogger({ module: 'channel-lifecycle-worker' });
const BATCH_SIZE = 12;
const PUBLICATION_CONCURRENCY = 4;
const SWEEP_INTERVAL_MS = 5_000;
const statuses = ['QUEUED', 'RETRY', 'PARTIAL', 'RUNNING', 'SUCCEEDED', 'UNSUPPORTED', 'FAILED'] as const;
interface Cursor { time: Date; channelId: string }

export function createChannelLifecycleWorker(): Worker<ChannelLifecycleJobData> {
  const connection = createRedisConnection('worker-channel-lifecycle');
  const worker = new Worker<ChannelLifecycleJobData>(QUEUE_NAMES.CHANNEL_LIFECYCLE, async ({ data }) => {
    await processChannelLifecycle(data.channelId);
  }, { connection, prefix: BULLMQ_PREFIX, concurrency: 4 });
  worker.on('failed', job => {
    log.warn({ channelId: job?.data.channelId }, 'Channel lifecycle worker job did not finish');
  });
  worker.on('error', () => { log.warn('Channel lifecycle worker queue unavailable'); });
  worker.on('closed', () => { connection.disconnect(); });
  return worker;
}

export function createChannelLifecycleSweep() {
  const positions = new Map<(typeof statuses)[number], Cursor>();
  return async (isStopping: () => boolean = () => false): Promise<void> => {
    const client = await withChannelQueueDeadline(() => channelLifecycleQueue.client);
    if (client.status !== 'ready') return;
    const now = new Date();
    for (const status of statuses) {
      if (isStopping()) return;
      const field = status === 'RUNNING' ? 'leaseExpiresAt' : 'nextAttemptAt';
      const cursor = positions.get(status);
      const rows = await prisma.channelLifecycle.findMany({
        where: {
          status, [field]: { lte: now },
          AND: [
            ...(status === 'RUNNING' ? [] : [{ OR: [
              { leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } },
            ] }]),
            ...(cursor ? [{ OR: [
              { [field]: { gt: cursor.time } },
              { [field]: cursor.time, channelId: { gt: cursor.channelId } },
            ] }] : []),
          ],
        },
        orderBy: [{ [field]: 'asc' }, { channelId: 'asc' }],
        take: BATCH_SIZE,
        select: { channelId: true, operationId: true, version: true, attemptCount: true,
          leaseExpiresAt: true, nextAttemptAt: true },
      });
      const last = rows.at(-1);
      const time = last?.[field];
      if (last && time && rows.length === BATCH_SIZE) positions.set(status, { time, channelId: last.channelId });
      else positions.delete(status);
      for (let offset = 0; offset < rows.length; offset += PUBLICATION_CONCURRENCY) {
        if (isStopping()) return;
        await Promise.all(rows.slice(offset, offset + PUBLICATION_CONCURRENCY).map(publishChannelLifecycle));
      }
    }
  };
}

export function startChannelLifecycleRecovery(): () => Promise<void> {
  const sweep = createChannelLifecycleSweep();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const tick = () => {
    if (stopping) return;
    active = sweep(() => stopping).catch(() => {
      log.warn('Channel lifecycle recovery scan unavailable; will retry');
    }).finally(() => {
      active = undefined;
      if (!stopping) timer = setTimeout(tick, SWEEP_INTERVAL_MS);
    });
  };
  tick();
  return async () => { stopping = true; clearTimeout(timer); await active; };
}
