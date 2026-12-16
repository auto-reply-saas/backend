import { createHash } from 'node:crypto';
import { createLogger } from '../utils/logger';
import { channelLifecycleQueue } from './queues';

const log = createLogger({ module: 'channel-lifecycle-publication' });
export interface ChannelLifecyclePublication { channelId: string; operationId: string; version: number; attemptCount: number }

export async function withChannelQueueDeadline<T>(run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(run), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Channel lifecycle queue timed out')), 2_500);
    })]);
  } finally { clearTimeout(timer); }
}

export async function publishChannelLifecycle(operation: ChannelLifecyclePublication): Promise<boolean> {
  try {
    await withChannelQueueDeadline(async () => {
      const client = await channelLifecycleQueue.client;
      if (client.status !== 'ready') throw new Error('Channel lifecycle queue unavailable');
      const id = 'channel-lifecycle-' + createHash('sha256')
        .update(JSON.stringify([operation.channelId, operation.operationId, operation.version, operation.attemptCount]))
        .digest('hex');
      const existing = await channelLifecycleQueue.getJob(id);
      if (existing) {
        const state = await existing.getState();
        if (state === 'failed' || state === 'completed') { await existing.retry(state); return; }
        if (state !== 'unknown') return;
      }
      await channelLifecycleQueue.add('reconcile-channel-lifecycle', { channelId: operation.channelId }, { jobId: id });
    });
    return true;
  } catch {
    log.warn({ channelId: operation.channelId }, 'Channel lifecycle publication deferred to durable recovery');
    return false;
  }
}
