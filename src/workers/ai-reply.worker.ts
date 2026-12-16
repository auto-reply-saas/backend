import { Worker, type Job } from 'bullmq';
import { agentRunner } from '../ai/agent.runner';
import { createRedisConnection } from '../config/redis';
import { createLogger } from '../utils/logger';
import { BULLMQ_PREFIX, QUEUE_NAMES, type AiReplyJobData } from './queues';

const log = createLogger({ module: 'ai-reply-worker' });

export async function processAiReplyJob(
  job: Pick<Job<AiReplyJobData>, 'data'>,
): Promise<void> {
  await agentRunner.runForInboundMessage(job.data);
}

export function createAiReplyWorker(): Worker<AiReplyJobData> {
  const connection = createRedisConnection('worker-ai-reply');
  const worker = new Worker<AiReplyJobData>(QUEUE_NAMES.AI_REPLY, processAiReplyJob, {
    connection,
    prefix: BULLMQ_PREFIX,
    concurrency: 8,
  });

  worker.on('failed', (job, err) => {
    log.error(
      {
        jobId: job?.id,
        conversationId: job?.data.conversationId,
        err: err.message,
      },
      'AI reply worker job failed',
    );
  });

  return worker;
}
