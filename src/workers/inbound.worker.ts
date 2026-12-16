import { Prisma, type Channel } from '@prisma/client';
import { Worker, type Job } from 'bullmq';
import { adapterRegistry } from '../adapters/registry';
import { aiRouter } from '../ai/router';
import { prisma } from '../config/db';
import { createRedisConnection } from '../config/redis';
import { channelIdentity } from '../modules/channels/channel-identity';
import { channelsService } from '../modules/channels/channels.service';
import { contactsService } from '../modules/contacts/contacts.service';
import { isConversationAiActive } from '../modules/conversations/conversation-mode';
import { conversationsService } from '../modules/conversations/conversations.service';
import { emitToConversation, emitToWorkspace } from '../realtime/dashboard.gateway';
import { cloudinaryService } from '../storage/cloudinary.service';
import { createLogger } from '../utils/logger';
import {
  aiReplyQueue,
  BULLMQ_PREFIX,
  leadExtractQueue,
  QUEUE_NAMES,
  type InboundJobData,
} from './queues';

import { reconcileNativeWhatsAppDeliveries } from './whatsapp-outbound-receipts';

const log = createLogger({ module: 'inbound-worker' });

async function resolveTargetChannel(data: InboundJobData): Promise<Channel | null> {
  if (data.channelId) {
    return prisma.channel.findFirst({
      where: {
        id: data.channelId,
        ...(data.workspaceId ? { workspaceId: data.workspaceId } : {}),
        isActive: true,
      },
    });
  }

  if (data.externalAccountId) {
    const matches = await prisma.channel.findMany({
      where: {
        provider: data.provider,
        externalAccountId: data.externalAccountId,
        isActive: true,
        ...(data.channelType ? { type: data.channelType } : {}),
        ...(data.workspaceId ? { workspaceId: data.workspaceId } : {}),
      },
      take: 2,
    });

    if (matches.length === 0) {
      return null;
    }

    if (matches.length > 1) {
      log.error(
        {
          provider: data.provider,
          channelType: data.channelType ?? 'AUTO',
          externalAccountId: data.externalAccountId,
          matchCount: matches.length,
        },
        'Ambiguous active channel mapping for externalAccountId; refusing to route',
      );
      return null;
    }

    return matches[0] ?? null;
  }

  // Only allow account-less fallback when explicitly scoped to a workspaceId
  // (e.g., workspace-specific webhook endpoint). Never route across tenants.
  if (data.workspaceId && data.channelType) {
    return prisma.channel.findFirst({
      where: {
        workspaceId: data.workspaceId,
        type: data.channelType,
        provider: data.provider,
        isActive: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  return null;
}

export async function processInboundJob(job: Pick<Job<InboundJobData>, 'data'>): Promise<void> {
  if (job.data.authenticatedWhatsAppStatus && job.data.channelType === 'WHATSAPP' && job.data.provider === 'NATIVE') {
    await reconcileNativeWhatsAppDeliveries(job.data.rawPayload);
  }
  const channel = await resolveTargetChannel(job.data);
  if (!channel) {
    log.warn(
      {
        channelType: job.data.channelType,
        provider: job.data.provider,
        externalAccountId: job.data.externalAccountId,
      },
      'No active channel matched inbound webhook payload; skipping',
    );
    return;
  }

  const workspace = await prisma.workspace.findUnique({
    where: { id: channel.workspaceId },
    select: { id: true, operationMode: true, aiEnabled: true },
  });
  if (!workspace) {
    log.warn({ workspaceId: channel.workspaceId }, 'Workspace not found for inbound message');
    return;
  }

  const adapter = adapterRegistry.getAdapter(channel.type, channel.provider);
  const adapterContext = channelsService.toAdapterContext(channel);
  const normalizedMessages = await adapter.parseInbound(job.data.rawPayload, adapterContext);

  for (const inbound of normalizedMessages) {
    if (inbound.externalMessageId) {
      const duplicate = await prisma.message.findFirst({
        where: {
          workspaceId: channel.workspaceId,
          externalMessageId: inbound.externalMessageId,
        },
        select: { id: true },
      });
      if (duplicate) {
        log.debug(
          { externalMessageId: inbound.externalMessageId },
          'Duplicate inbound message skipped',
        );
        continue;
      }
    }

    // Re-upload external temporary media URLs to workspace-isolated Cloudinary folder
    let persistedMediaUrl: string | undefined;
    let persistedMediaPublicId: string | undefined;
    let persistedMediaMime = inbound.mediaMimeType;

    if (inbound.mediaRemoteUrl) {
      try {
        const uploaded = await cloudinaryService.uploadFromRemoteUrl({
          workspaceId: channel.workspaceId,
          folderType: 'media',
          url: inbound.mediaRemoteUrl,
          mimeType: inbound.mediaMimeType,
          headers: inbound.mediaAuthHeaders,
          filename: inbound.mediaFilename,
        });
        persistedMediaUrl = uploaded.secureUrl;
        persistedMediaPublicId = uploaded.publicId;
        persistedMediaMime = uploaded.mimeType;
      } catch (err) {
        log.error(
          { err, workspaceId: channel.workspaceId, url: inbound.mediaRemoteUrl },
          'Failed to persist inbound media to Cloudinary; continuing with message text',
        );
      }
    }

    // Transcribe inbound voice notes via Groq Whisper
    let transcript: string | undefined;
    if (inbound.contentType === 'AUDIO' && persistedMediaUrl) {
      try {
        if (persistedMediaPublicId?.startsWith('local:')) {
          const audioBuffer = await cloudinaryService.readLocalAsset(persistedMediaPublicId);
          transcript = await aiRouter.transcribeVoiceNoteBuffer(
            audioBuffer,
            inbound.mediaFilename ?? 'voice-note.ogg',
          );
        } else {
          transcript = await aiRouter.transcribeVoiceNote(persistedMediaUrl);
        }
      } catch (err) {
        log.warn(
          { err, workspaceId: channel.workspaceId },
          'Groq Whisper voice-note transcription failed',
        );
      }
    }

    const contact = await contactsService.upsertFromInbound({
      workspaceId: channel.workspaceId,
      channelType: channel.type,
      externalId: inbound.contactExternalId,
      name: inbound.contactName,
      email: inbound.contactEmail,
      phone: inbound.contactPhone,
      avatarUrl: inbound.contactAvatarUrl,
    });

    const previewText = transcript || inbound.text || `[${inbound.contentType}]`;
    const conversation = await conversationsService.findOrCreateForInbound({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      contactId: contact.id,
      preview: previewText,
      expectedIdentity: channelIdentity(channel, adapterContext.config),
    });
    if (!conversation) {
      log.info({ channelId: channel.id }, 'Channel became inactive or changed before inbound persistence');
      continue;
    }

    let message;
    try {
      message = await prisma.message.create({
        data: {
          workspaceId: channel.workspaceId,
          conversationId: conversation.id,
          senderType: 'CUSTOMER',
          contentType: inbound.contentType,
          body: inbound.text,
          mediaUrl: persistedMediaUrl,
          mediaPublicId: persistedMediaPublicId,
          mediaMimeType: persistedMediaMime,
          transcript,
          externalMessageId: inbound.externalMessageId,
          deliveryStatus: 'DELIVERED',
          metadata: {
            channelType: channel.type,
            provider: channel.provider,
          },
          createdAt: inbound.timestamp,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        log.debug(
          { workspaceId: channel.workspaceId, externalMessageId: inbound.externalMessageId },
          'Concurrent duplicate inbound message skipped via unique constraint',
        );
        continue;
      }
      throw err;
    }

    await Promise.all([
      emitToWorkspace(channel.workspaceId, 'conversation:updated', { conversation }),
      emitToConversation(channel.workspaceId, conversation.id, 'message:new', { message }),
    ]);

    const meaningfulText = (transcript ?? inbound.text ?? '').trim();
    if (meaningfulText.length >= 3) {
      await leadExtractQueue
        .add(
          'extract-lead',
          {
            workspaceId: channel.workspaceId,
            conversationId: conversation.id,
            contactId: contact.id,
          },
          {
            jobId: `lead-${conversation.id}-${message.id}`,
            delay: 1000,
          },
        )
        .catch((err: unknown) => {
          log.warn({ err }, 'Failed to enqueue lead extraction job');
        });
    }

    if (isConversationAiActive(workspace, conversation)) {
      await aiReplyQueue.add('generate-ai-reply', {
        workspaceId: channel.workspaceId,
        conversationId: conversation.id,
        triggerMessageId: message.id,
      });
    } else {
      log.debug(
        {
          workspaceId: channel.workspaceId,
          conversationId: conversation.id,
          operationMode: workspace.operationMode,
          modeOverride: conversation.modeOverride,
        },
        'Inbound saved in NORMAL_MODE; skipping AI auto-reply queue',
      );
    }
  }
}

export function createInboundWorker(): Worker<InboundJobData> {
  const connection = createRedisConnection('worker-inbound');
  const worker = new Worker<InboundJobData>(QUEUE_NAMES.INBOUND, processInboundJob, {
    connection,
    prefix: BULLMQ_PREFIX,
    concurrency: 10,
  });

  worker.on('failed', (job, err) => {
    log.error({ jobId: job?.id, err: err.message }, 'Inbound worker job failed');
  });

  return worker;
}
