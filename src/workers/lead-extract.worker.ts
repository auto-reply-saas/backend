import { Worker, type Job } from 'bullmq';
import { extractAndMergeLeadData } from '../ai/lead-extractor';
import { createRedisConnection } from '../config/redis';
import { emitToWorkspace } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { BULLMQ_PREFIX, QUEUE_NAMES, type LeadExtractJobData } from './queues';

const log = createLogger({ module: 'lead-extract-worker' });

export async function processLeadExtractJob(
  job: Pick<Job<LeadExtractJobData>, 'data'>,
): Promise<void> {
  const { workspaceId, conversationId, contactId } = job.data;

  const result = await extractAndMergeLeadData({
    workspaceId,
    conversationId,
    contactId,
  });

  if (result?.updated) {
    await emitToWorkspace(workspaceId, 'contact:updated', {
      contact: result.contact,
      conversationId,
    });
    log.debug(
      { workspaceId, contactId, tags: result.contact.tags },
      'Lead data merged and contact:updated emitted',
    );
  }
}

export function createLeadExtractWorker(): Worker<LeadExtractJobData> {
  const connection = createRedisConnection('worker-lead-extract');
  const worker = new Worker<LeadExtractJobData>(
    QUEUE_NAMES.LEAD_EXTRACT,
    processLeadExtractJob,
    {
      connection,
      prefix: BULLMQ_PREFIX,
      concurrency: 6,
    },
  );

  worker.on('failed', (job, err) => {
    log.error(
      {
        jobId: job?.id,
        conversationId: job?.data.conversationId,
        err: err.message,
      },
      'Lead extract worker job failed',
    );
  });

  return worker;
}
