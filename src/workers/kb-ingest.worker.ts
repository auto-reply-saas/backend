import { Worker, type Job } from 'bullmq';
import { ragService } from '../ai/rag.service';
import { createRedisConnection } from '../config/redis';
import { emitToWorkspace } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { BULLMQ_PREFIX, QUEUE_NAMES, type KbIngestJobData } from './queues';

const log = createLogger({ module: 'kb-ingest-worker' });

async function processKbIngestJob(job: Job<KbIngestJobData>): Promise<void> {
  const { workspaceId, documentId } = job.data;
  const chunkCount = await ragService.ingestDocument(workspaceId, documentId);

  await emitToWorkspace(workspaceId, 'kb:ingested', {
    documentId,
    status: 'READY',
    chunkCount,
  });
}

export function createKbIngestWorker(): Worker<KbIngestJobData> {
  const connection = createRedisConnection('worker-kb-ingest');
  const worker = new Worker<KbIngestJobData>(QUEUE_NAMES.KB_INGEST, processKbIngestJob, {
    connection,
    prefix: BULLMQ_PREFIX,
    concurrency: 4,
  });

  worker.on('failed', (job, err) => {
    log.error(
      {
        jobId: job?.id,
        documentId: job?.data.documentId,
        err: err.message,
      },
      'KB ingest worker job failed',
    );
    if (job?.data.workspaceId && job.data.documentId) {
      void emitToWorkspace(job.data.workspaceId, 'kb:ingested', {
        documentId: job.data.documentId,
        status: 'FAILED',
        error: err.message,
      });
    }
  });

  return worker;
}
