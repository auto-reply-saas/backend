import { createLogger } from '../utils/logger';
import { outboundQueue, type OutboundJobData } from './queues';

const log = createLogger({ module: 'outbound-publication' });
const PUBLISH_TIMEOUT_MS = 2_500;
export async function withOutboundDeadline<T>(
  operation: () => Promise<T>, timeoutMs = PUBLISH_TIMEOUT_MS,
  timeoutError = new Error('Outbound operation timed out'),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeoutError), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function outboundJobId(messageId: string, attemptCount: number): string {
  return 'outbound-' + messageId + '-' + attemptCount;
}

export async function publishOutboundMessage(
  name: string, data: OutboundJobData, attemptCount: number, reopenTerminalJob = false,
): Promise<boolean> {
  try {
    await withOutboundDeadline(async () => {
      const client = await outboundQueue.client;
      if (client.status !== 'ready') throw new Error('Outbound queue is unavailable');
      const jobId = outboundJobId(data.messageId, attemptCount);
      if (reopenTerminalJob) {
        const existing = await outboundQueue.getJob(jobId);
        if (existing) {
          const state = await existing.getState();
          if (state === 'failed' || state === 'completed') {
            await existing.retry(state);
            return;
          }
          if (state !== 'unknown') return;
        }
      }
      await outboundQueue.add(name, data, { jobId });
    });
    return true;
  } catch {
    log.warn({ messageId: data.messageId }, 'Outbound publication unavailable; database recovery will retry');
    return false;
  }
}

export async function announceCommittedOutbound(messageId: string, announce: () => Promise<unknown>): Promise<void> {
  try {
    await withOutboundDeadline(announce);
  } catch {
    log.warn({ messageId }, 'Outbound message committed; realtime notification unavailable');
  }
}
