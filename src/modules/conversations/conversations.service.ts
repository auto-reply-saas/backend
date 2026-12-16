import type { ConversationModeOverride, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { emitToConversation, emitToWorkspace } from '../../realtime/dashboard.gateway';
import { decryptJson } from '../../utils/crypto';
import { channelIdentity, sameChannelIdentity, type ChannelIdentity } from '../channels/channel-identity';
import { NotFoundError } from '../../utils/errors';
import {
  getEffectiveConversationMode,
  type WorkspaceModeFields,
} from './conversation-mode';
import type {
  HandoffConversationInput,
  ListConversationsQuery,
  SwitchConversationModeInput,
  UpdateConversationInput,
} from './conversations.schemas';

export class ConversationsService {
  private async getWorkspaceMode(workspaceId: string): Promise<WorkspaceModeFields> {
    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { operationMode: true, aiEnabled: true },
    });
    if (!workspace) {
      throw new NotFoundError('Workspace');
    }
    return workspace;
  }

  public async findOrCreateForInbound(params: {
    workspaceId: string;
    channelId: string;
    contactId: string;
    preview: string;
    expectedIdentity: ChannelIdentity;
  }) {
    const workspace = await this.getWorkspaceMode(params.workspaceId);

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Channel" WHERE "id" = ${params.channelId} AND "workspaceId" = ${params.workspaceId} FOR UPDATE`;
      const channel = await tx.channel.findFirst({
        where: { id: params.channelId, workspaceId: params.workspaceId, isActive: true },
      });
      if (!channel) return null;
      const config = channel.encryptedConfig
        ? decryptJson<Record<string, unknown>>(channel.encryptedConfig) : {};
      config.widgetPublicKey ??= channel.widgetPublicKey;
      if (!sameChannelIdentity(params.expectedIdentity, channelIdentity(channel, config))) return null;
      const existing = await tx.conversation.findFirst({
        where: {
          workspaceId: params.workspaceId,
          channelId: params.channelId,
          contactId: params.contactId,
          status: { notIn: ['CLOSED'] },
        },
        orderBy: { lastMessageAt: 'desc' },
      });

      if (existing) {
        const updated = await tx.conversation.update({
          where: { id: existing.id },
          data: {
            status: existing.status === 'RESOLVED' ? 'OPEN' : existing.status,
            lastMessageAt: new Date(),
            lastMessagePreview: params.preview.slice(0, 200),
            unreadCount: { increment: 1 },
          },
          include: {
            channel: true,
            contact: true,
            assignedTo: {
              include: {
                user: { select: { id: true, name: true, email: true, avatarUrl: true } },
              },
            },
          },
        });
        return {
          ...updated,
          effectiveMode: getEffectiveConversationMode(workspace, updated),
        };
      }

      const created = await tx.conversation.create({
        data: {
          workspaceId: params.workspaceId,
          channelId: params.channelId,
          contactId: params.contactId,
          status: 'OPEN',
          aiPaused: false,
          modeOverride: 'INHERIT',
          lastMessageAt: new Date(),
          lastMessagePreview: params.preview.slice(0, 200),
          unreadCount: 1,
        },
        include: {
          channel: true,
          contact: true,
          assignedTo: {
            include: {
              user: { select: { id: true, name: true, email: true, avatarUrl: true } },
            },
          },
        },
      });

      return {
        ...created,
        effectiveMode: getEffectiveConversationMode(workspace, created),
      };
    }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 90_000 });
  }

  public async list(workspaceId: string, query: ListConversationsQuery) {
    const workspace = await this.getWorkspaceMode(workspaceId);
    const workspaceAiOn =
      workspace.operationMode === 'AI_MODE' && workspace.aiEnabled;

    let effectiveModeFilter: Prisma.ConversationWhereInput = {};
    if (query.effectiveMode === 'AI') {
      effectiveModeFilter = workspaceAiOn
        ? {
            OR: [
              { modeOverride: 'FORCE_AI', aiPaused: false },
              { modeOverride: 'INHERIT', aiPaused: false },
            ],
          }
        : { modeOverride: 'FORCE_AI', aiPaused: false };
    } else if (query.effectiveMode === 'NORMAL') {
      effectiveModeFilter = workspaceAiOn
        ? {
            OR: [
              { modeOverride: 'FORCE_NORMAL' },
              { aiPaused: true },
            ],
          }
        : {
            OR: [
              { modeOverride: 'FORCE_NORMAL' },
              { modeOverride: 'INHERIT' },
              { aiPaused: true },
            ],
          };
    }

    const where: Prisma.ConversationWhereInput = {
      workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.assignedToId ? { assignedToId: query.assignedToId } : {}),
      ...(query.aiPaused !== undefined ? { aiPaused: query.aiPaused } : {}),
      ...(query.channelType ? { channel: { type: query.channelType } } : {}),
      ...effectiveModeFilter,
      ...(query.search
        ? {
            OR: [
              { lastMessagePreview: { contains: query.search, mode: 'insensitive' } },
              {
                contact: {
                  OR: [
                    { name: { contains: query.search, mode: 'insensitive' } },
                    { email: { contains: query.search, mode: 'insensitive' } },
                    { phone: { contains: query.search, mode: 'insensitive' } },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const items = await prisma.conversation.findMany({
      where,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      include: {
        channel: { select: { id: true, type: true, name: true, provider: true } },
        contact: true,
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
        _count: {
          select: { tickets: true },
        },
      },
    });

    const hasMore = items.length > query.limit;
    const sliced = hasMore ? items.slice(0, query.limit) : items;
    const nextCursor = hasMore ? sliced[sliced.length - 1]?.id ?? null : null;

    return {
      conversations: sliced.map((c) => ({
        ...c,
        effectiveMode: getEffectiveConversationMode(workspace, c),
      })),
      nextCursor,
    };
  }

  public async getById(workspaceId: string, conversationId: string) {
    const [workspace, conversation] = await Promise.all([
      this.getWorkspaceMode(workspaceId),
      prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        include: {
          channel: { select: { id: true, type: true, name: true, provider: true } },
          contact: true,
          assignedTo: {
            include: {
              user: { select: { id: true, name: true, email: true, avatarUrl: true } },
            },
          },
          tickets: {
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
    ]);

    if (!conversation) {
      throw new NotFoundError('Conversation');
    }

    return {
      ...conversation,
      effectiveMode: getEffectiveConversationMode(workspace, conversation),
    };
  }

  public async update(
    workspaceId: string,
    conversationId: string,
    input: UpdateConversationInput,
  ) {
    const [workspace, existing] = await Promise.all([
      this.getWorkspaceMode(workspaceId),
      prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        select: { id: true },
      }),
    ]);

    if (!existing) {
      throw new NotFoundError('Conversation');
    }

    if (input.assignedToId) {
      const member = await prisma.workspaceMember.findFirst({
        where: { id: input.assignedToId, workspaceId },
        select: { id: true },
      });
      if (!member) {
        throw new NotFoundError('Assigned workspace member');
      }
    }

    let resolvedModeOverride: ConversationModeOverride | undefined = input.modeOverride;
    let resolvedAiPaused: boolean | undefined = input.aiPaused;

    if (input.modeOverride !== undefined && input.aiPaused === undefined) {
      resolvedAiPaused =
        input.modeOverride === 'FORCE_NORMAL'
          ? true
          : input.modeOverride === 'FORCE_AI'
            ? false
            : workspace.operationMode === 'NORMAL_MODE' || !workspace.aiEnabled;
    } else if (input.aiPaused !== undefined && input.modeOverride === undefined) {
      resolvedModeOverride = input.aiPaused
        ? 'FORCE_NORMAL'
        : workspace.operationMode === 'NORMAL_MODE' || !workspace.aiEnabled
          ? 'FORCE_AI'
          : 'INHERIT';
    }

    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: {
        status: input.status,
        aiPaused: resolvedAiPaused,
        modeOverride: resolvedModeOverride,
        assignedToId: input.assignedToId,
        subject: input.subject,
        ...(input.markRead ? { unreadCount: 0 } : {}),
      },
      include: {
        channel: { select: { id: true, type: true, name: true, provider: true } },
        contact: true,
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    const enriched = {
      ...updated,
      effectiveMode: getEffectiveConversationMode(workspace, updated),
    };

    await emitToWorkspace(workspaceId, 'conversation:updated', { conversation: enriched });
    return enriched;
  }

  public async switchMode(
    workspaceId: string,
    conversationId: string,
    input: SwitchConversationModeInput,
  ) {
    const [workspace, existing] = await Promise.all([
      this.getWorkspaceMode(workspaceId),
      prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        select: { id: true },
      }),
    ]);

    if (!existing) {
      throw new NotFoundError('Conversation');
    }

    const nextData =
      input.mode === 'NORMAL'
        ? {
            aiPaused: true,
            modeOverride: 'FORCE_NORMAL' as const,
            status: 'HUMAN_REQUIRED' as const,
          }
        : {
            aiPaused: false,
            modeOverride: (workspace.operationMode === 'NORMAL_MODE' || !workspace.aiEnabled
              ? 'FORCE_AI'
              : 'INHERIT') as ConversationModeOverride,
            status: 'AI_HANDLED' as const,
          };

    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: nextData,
      include: {
        channel: { select: { id: true, type: true, name: true, provider: true } },
        contact: true,
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    const enriched = {
      ...updated,
      effectiveMode: getEffectiveConversationMode(workspace, updated),
    };

    await emitToWorkspace(workspaceId, 'conversation:updated', { conversation: enriched });
    return enriched;
  }

  public async handoffToHuman(
    workspaceId: string,
    conversationId: string,
    input: HandoffConversationInput,
  ) {
    const [workspace, existing] = await Promise.all([
      this.getWorkspaceMode(workspaceId),
      prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        select: { id: true },
      }),
    ]);

    if (!existing) {
      throw new NotFoundError('Conversation');
    }

    if (input.assignedToId) {
      const member = await prisma.workspaceMember.findFirst({
        where: { id: input.assignedToId, workspaceId },
        select: { id: true },
      });
      if (!member) {
        throw new NotFoundError('Assigned workspace member');
      }
    }

    const [conversation, systemMessage] = await prisma.$transaction([
      prisma.conversation.update({
        where: { id: conversationId },
        data: {
          status: 'HUMAN_REQUIRED',
          aiPaused: true,
          modeOverride: 'FORCE_NORMAL',
          ...(input.assignedToId !== undefined ? { assignedToId: input.assignedToId } : {}),
        },
        include: {
          channel: { select: { id: true, type: true, name: true, provider: true } },
          contact: true,
          assignedTo: {
            include: {
              user: { select: { id: true, name: true, email: true, avatarUrl: true } },
            },
          },
        },
      }),
      prisma.message.create({
        data: {
          workspaceId,
          conversationId,
          senderType: 'SYSTEM',
          contentType: 'TEXT',
          body: input.reason
            ? `Conversation handed off to human agent: ${input.reason}`
            : 'Conversation handed off to human agent (AI auto-reply paused)',
          deliveryStatus: 'DELIVERED',
        },
      }),
    ]);
    const result = { conversation, systemMessage };

    const enriched = {
      ...result.conversation,
      effectiveMode: getEffectiveConversationMode(workspace, result.conversation),
    };

    await Promise.all([
      emitToWorkspace(workspaceId, 'conversation:updated', {
        conversation: enriched,
      }),
      emitToConversation(workspaceId, conversationId, 'message:new', {
        message: result.systemMessage,
      }),
    ]);

    return enriched;
  }

  public async resumeAi(workspaceId: string, conversationId: string) {
    const [workspace, existing] = await Promise.all([
      this.getWorkspaceMode(workspaceId),
      prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        select: { id: true },
      }),
    ]);

    if (!existing) {
      throw new NotFoundError('Conversation');
    }

    const modeOverride: ConversationModeOverride =
      workspace.operationMode === 'NORMAL_MODE' || !workspace.aiEnabled
        ? 'FORCE_AI'
        : 'INHERIT';

    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: {
        aiPaused: false,
        modeOverride,
        status: 'AI_HANDLED',
      },
      include: {
        channel: { select: { id: true, type: true, name: true, provider: true } },
        contact: true,
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    const enriched = {
      ...updated,
      effectiveMode: getEffectiveConversationMode(workspace, updated),
    };

    await emitToWorkspace(workspaceId, 'conversation:updated', { conversation: enriched });
    return enriched;
  }
}

export const conversationsService = new ConversationsService();
