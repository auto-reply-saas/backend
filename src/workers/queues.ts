import { Queue, type JobsOptions } from 'bullmq';
import { env } from '../config/env';
import { createRedisConnection } from '../config/redis';
import type { NormalizedChannelType, NormalizedProviderType } from '../adapters/types';

export const BULLMQ_PREFIX = env.NODE_ENV === 'test' ? 'bull-test' : 'bull';

export const QUEUE_NAMES = {
  INBOUND: 'inbound-queue',
  AI_REPLY: 'ai-reply-queue',
  OUTBOUND: 'outbound-queue',
  KB_INGEST: 'kb-ingest-queue',
  CHANNEL_LIFECYCLE: 'channel-lifecycle-queue',
  LEAD_EXTRACT: 'lead-extract-queue',
} as const;

export interface ChannelLifecycleJobData { channelId: string }

export interface InboundJobData {
  authenticatedWhatsAppStatus?: boolean;
  workspaceId?: string;
  channelId?: string;
  channelType?: NormalizedChannelType;
  provider: NormalizedProviderType;
  externalAccountId?: string;
  rawPayload: unknown;
  receivedAt: string;
}

export interface AiReplyJobData {
  workspaceId: string;
  conversationId: string;
  triggerMessageId: string;
}

export interface OutboundJobData {
  workspaceId: string;
  conversationId: string;
  messageId: string;
}

export interface KbIngestJobData {
  workspaceId: string;
  documentId: string;
}

export interface LeadExtractJobData {
  workspaceId: string;
  conversationId: string;
  contactId: string;
}

const defaultJobOptions: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2000,
  },
  removeOnComplete: {
    count: 500,
    age: 3600 * 24,
  },
  removeOnFail: {
    count: 1000,
  },
};

const queueConnection = createRedisConnection('bullmq-queues');
const outboundQueueConnection = createRedisConnection('outbound-publication', {
  maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 2_000,
});

const channelLifecycleConnection = createRedisConnection('channel-lifecycle-publication', {
  maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 2_000,
});

export const channelLifecycleQueue = new Queue<ChannelLifecycleJobData>(QUEUE_NAMES.CHANNEL_LIFECYCLE, {
  connection: channelLifecycleConnection, prefix: BULLMQ_PREFIX, defaultJobOptions,
});
channelLifecycleQueue.on('error', () => undefined);

export const inboundQueue = new Queue<InboundJobData>(QUEUE_NAMES.INBOUND, {
  connection: queueConnection,
  prefix: BULLMQ_PREFIX,
  defaultJobOptions,
});

export const aiReplyQueue = new Queue<AiReplyJobData>(QUEUE_NAMES.AI_REPLY, {
  connection: queueConnection,
  prefix: BULLMQ_PREFIX,
  defaultJobOptions,
});

export const outboundQueue = new Queue<OutboundJobData>(QUEUE_NAMES.OUTBOUND, {
  connection: outboundQueueConnection,
  prefix: BULLMQ_PREFIX,
  defaultJobOptions,
});

export const kbIngestQueue = new Queue<KbIngestJobData>(QUEUE_NAMES.KB_INGEST, {
  connection: queueConnection,
  prefix: BULLMQ_PREFIX,
  defaultJobOptions: {
    ...defaultJobOptions,
    attempts: 2,
  },
});

export const leadExtractQueue = new Queue<LeadExtractJobData>(QUEUE_NAMES.LEAD_EXTRACT, {
  connection: queueConnection,
  prefix: BULLMQ_PREFIX,
  defaultJobOptions: {
    ...defaultJobOptions,
    attempts: 2,
  },
});

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    inboundQueue.close(),
    aiReplyQueue.close(),
    outboundQueue.close(),
    channelLifecycleQueue.close(),
    kbIngestQueue.close(),
    leadExtractQueue.close(),
  ]);
  outboundQueueConnection.disconnect();
  channelLifecycleConnection.disconnect();
  if (queueConnection.status !== 'end') {
    await queueConnection.quit();
  }
}
