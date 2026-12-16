import type { MessageContentType } from '@prisma/client';
import { prisma } from '../../config/db';
import { emitToConversation, emitToWorkspace } from '../../realtime/dashboard.gateway';
import { cloudinaryService } from '../../storage/cloudinary.service';
import { NotFoundError } from '../../utils/errors';
import { announceCommittedOutbound, publishOutboundMessage } from '../../workers/outbound-publication';
import { getEffectiveConversationMode } from '../conversations/conversation-mode';
import type { ListMessagesQuery, SendAgentMessageInput } from './messages.schemas';

function inferContentTypeFromMime(mimeType: string): MessageContentType {
  const mime = mimeType.toLowerCase();
  if (mime.startsWith('image/')) return 'IMAGE';
  if (mime.startsWith('audio/')) return 'AUDIO';
  if (mime.startsWith('video/')) return 'VIDEO';
  return 'DOCUMENT';
}

export class MessagesService {
  public async listByConversation(
    workspaceId: string,
    conversationId: string,
    query: ListMessagesQuery,
  ) {
    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      select: { id: true },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation');
    }

    const items = await prisma.message.findMany({
      where: { workspaceId, conversationId },
      omit: { outboundReceipt: true, outboundClaimId: true, outboundClaimExpiresAt: true, outboundSubmitStartedAt: true },
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const hasMore = items.length > query.limit;
    const sliced = hasMore ? items.slice(0, query.limit) : items;
    const nextCursor = hasMore ? sliced[sliced.length - 1]?.id ?? null : null;

    // Return chronological order for chat UI rendering
    return {
      messages: sliced.reverse(),
      nextCursor,
    };
  }

  public async sendAgentMessage(
    workspaceId: string,
    conversationId: string,
    senderUserId: string,
    input: SendAgentMessageInput,
  ) {
    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      select: { id: true, status: true },
    });

    if (!conversation) {
      throw new NotFoundError('Conversation');
    }

    const now = new Date();
    const [message, updatedConversation] = await prisma.$transaction([
      prisma.message.create({
        data: {
          workspaceId,
          conversationId,
          senderType: 'AGENT',
          senderId: senderUserId,
          contentType: input.contentType,
          body: input.body,
          mediaUrl: input.mediaUrl,
          mediaPublicId: input.mediaPublicId,
          mediaMimeType: input.mediaMimeType,
          deliveryStatus: 'PENDING',
          metadata: input.mediaFilename ? { filename: input.mediaFilename } : {},
          createdAt: now,
        },
      }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: {
          aiPaused: input.pauseAi,
          ...(input.pauseAi ? { modeOverride: 'FORCE_NORMAL' as const } : {}),
          status: input.pauseAi ? 'OPEN' : conversation.status,
          lastMessageAt: now,
          lastMessagePreview: input.body.slice(0, 200),
          unreadCount: 0,
        },
      }),
    ]);
    const result = { message, updatedConversation };

    await publishOutboundMessage('dispatch-agent-message', {
      workspaceId,
      conversationId,
      messageId: result.message.id,
    }, result.message.outboundAttemptCount);

    await announceCommittedOutbound(result.message.id, async () => {
      const workspace = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { operationMode: true, aiEnabled: true },
      });

      const enrichedConversation = workspace
        ? {
            ...result.updatedConversation,
            effectiveMode: getEffectiveConversationMode(workspace, result.updatedConversation),
          }
        : result.updatedConversation;

      await Promise.all([
        emitToConversation(workspaceId, conversationId, 'message:new', {
          message: result.message,
        }),
        emitToWorkspace(workspaceId, 'conversation:updated', {
          conversation: enrichedConversation,
        }),
      ]);
    });

    return result.message;
  }

  public async uploadMediaAndSend(params: {
    workspaceId: string;
    conversationId: string;
    senderUserId: string;
    buffer: Buffer;
    mimeType: string;
    filename: string;
    caption?: string;
    pauseAi?: boolean;
  }) {
    const uploaded = await cloudinaryService.uploadBuffer({
      workspaceId: params.workspaceId,
      folderType: 'media',
      buffer: params.buffer,
      mimeType: params.mimeType,
      filename: params.filename,
    });

    const contentType = inferContentTypeFromMime(params.mimeType);

    return this.sendAgentMessage(params.workspaceId, params.conversationId, params.senderUserId, {
      contentType,
      body: params.caption?.trim() || params.filename || `[${contentType}]`,
      mediaUrl: uploaded.secureUrl,
      mediaPublicId: uploaded.publicId,
      mediaMimeType: uploaded.mimeType,
      mediaFilename: params.filename,
      pauseAi: params.pauseAi ?? true,
    });
  }
}

export const messagesService = new MessagesService();
