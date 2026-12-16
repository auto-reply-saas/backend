import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import { prisma } from '../config/db';
import { createRedisConnection } from '../config/redis';
import { createLogger } from '../utils/logger';
import { BULLMQ_PREFIX, QUEUE_NAMES, type AiReplyJobData } from './queues';

const log = createLogger({ module: 'ai-reply-recovery' });
const statuses = ['PROCESSING', 'EFFECTS_STARTED'] as const;
const BATCH_SIZE = 16;
const CONCURRENCY = 4;
const INTERVAL_MS = 5_000;
const REDIS_DEADLINE_MS = 2_500;
type RecoveryQueue = Pick<Queue<AiReplyJobData>, 'client' | 'getJob' | 'add'>;
interface Cursor { leaseExpiresAt: Date; triggerMessageId: string }

function recoveryId(triggerMessageId: string, claimId: string): string {
  return 'ai-recover-' + createHash('sha256').update(JSON.stringify([triggerMessageId, claimId])).digest('hex');
}

async function withRedisDeadline<T>(run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('AI recovery queue timed out')), REDIS_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function requeue(queue: RecoveryQueue, data: AiReplyJobData, claimId: string): Promise<void> {
  await withRedisDeadline(async () => {
    const jobId = recoveryId(data.triggerMessageId, claimId);
    const existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed' || state === 'failed') {
        await existing.retry(state);
        return;
      }
      if (state !== 'unknown') return;
    }
    await queue.add('recover-ai-reply', data, {
      jobId, attempts: 3, backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { age: 86_400, count: 500 }, removeOnFail: { count: 1_000 },
    });
  });
}

export function createAiReplyRecoverySweep(queue: RecoveryQueue) {
  const positions = new Map<(typeof statuses)[number], Cursor>();
  return async (isStopping: () => boolean = () => false): Promise<void> => {
    const client = await withRedisDeadline(() => queue.client);
    if (client.status !== 'ready') return;
    const now = new Date();
    for (const status of statuses) {
      if (isStopping()) return;
      const cursor = positions.get(status);
      const rows = await prisma.aiReplyGeneration.findMany({
        where: {
          status, leaseExpiresAt: { lte: now },
          ...(cursor ? { OR: [
            { leaseExpiresAt: { gt: cursor.leaseExpiresAt } },
            { leaseExpiresAt: cursor.leaseExpiresAt, triggerMessageId: { gt: cursor.triggerMessageId } },
          ] } : {}),
        },
        orderBy: [{ leaseExpiresAt: 'asc' }, { triggerMessageId: 'asc' }], take: BATCH_SIZE,
        select: { workspaceId: true, conversationId: true, triggerMessageId: true, claimId: true, leaseExpiresAt: true },
      });
      const last = rows.at(-1);
      if (last?.leaseExpiresAt && rows.length === BATCH_SIZE) {
        positions.set(status, { triggerMessageId: last.triggerMessageId, leaseExpiresAt: last.leaseExpiresAt });
      } else positions.delete(status);
      for (let offset = 0; offset < rows.length; offset += CONCURRENCY) {
        if (isStopping()) return;
        const outcomes = await Promise.allSettled(rows.slice(offset, offset + CONCURRENCY).map(row => requeue(queue, {
          workspaceId: row.workspaceId, conversationId: row.conversationId, triggerMessageId: row.triggerMessageId,
        }, row.claimId)));
        if (outcomes.some(result => result.status === 'rejected')) log.warn('Some AI recovery jobs could not be published; will recheck database');
      }
    }
  };
}

export function startAiReplyRecovery(): () => Promise<void> {
  const connection = createRedisConnection('ai-reply-recovery', {
    maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 2_000,
  });
  const queue = new Queue<AiReplyJobData>(QUEUE_NAMES.AI_REPLY, { connection, prefix: BULLMQ_PREFIX });
  queue.on('error', () => { log.warn('AI recovery queue connection unavailable'); });
  const sweep = createAiReplyRecoverySweep(queue);
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  const tick = () => {
    if (stopping) return;
    active = sweep(() => stopping).catch(() => {
      log.warn('AI recovery scan unavailable; will retry');
    }).finally(() => {
      active = undefined;
      if (!stopping) timer = setTimeout(tick, INTERVAL_MS);
    });
  };
  tick();
  return async () => {
    stopping = true;
    clearTimeout(timer);
    await active;
    try { await withRedisDeadline(() => queue.close()); } finally { connection.disconnect(); }
  };
}
