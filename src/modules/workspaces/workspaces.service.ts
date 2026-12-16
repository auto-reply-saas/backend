import crypto from 'node:crypto';
import { Prisma, type WorkspaceOperationMode } from '@prisma/client';
import { prisma } from '../../config/db';
import { emitToWorkspace } from '../../realtime/dashboard.gateway';
import { ConflictError, NotFoundError } from '../../utils/errors';
import type {
  AddMemberInput,
  CreateWorkspaceInput,
  SwitchWorkspaceModeInput,
  UpdateMemberRoleInput,
  UpdateWorkspaceInput,
} from './workspaces.schemas';

function generateSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'workspace'}-${crypto.randomBytes(3).toString('hex')}`;
}

export class WorkspacesService {
  public async listForUser(userId: string) {
    const memberships = await prisma.workspaceMember.findMany({
      where: { userId },
      include: { workspace: true },
      orderBy: { createdAt: 'desc' },
    });

    return memberships.map((m) => ({
      role: m.role,
      membershipId: m.id,
      ...m.workspace,
    }));
  }

  public async create(userId: string, input: CreateWorkspaceInput) {
    return prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: {
          name: input.name,
          slug: generateSlug(input.name),
          businessType: input.businessType,
          timezone: input.timezone ?? 'UTC',
        },
      });

      await tx.workspaceMember.create({
        data: {
          workspaceId: workspace.id,
          userId,
          role: 'OWNER',
        },
      });

      return workspace;
    });
  }

  public async getById(workspaceId: string) {
    const workspace = await prisma.workspace.findUnique({
      where: { id: workspaceId },
    });

    if (!workspace) {
      throw new NotFoundError('Workspace');
    }

    return workspace;
  }

  public async update(workspaceId: string, input: UpdateWorkspaceInput) {
    let resolvedOperationMode: WorkspaceOperationMode | undefined = input.operationMode;
    let resolvedAiEnabled: boolean | undefined = input.aiEnabled;

    if (input.operationMode !== undefined && input.aiEnabled === undefined) {
      resolvedAiEnabled = input.operationMode === 'AI_MODE';
    } else if (input.aiEnabled !== undefined && input.operationMode === undefined) {
      resolvedOperationMode = input.aiEnabled ? 'AI_MODE' : 'NORMAL_MODE';
    }

    const updated = await prisma.$transaction(
      async (tx) => {
        const workspace = await tx.workspace.update({
          where: { id: workspaceId },
          data: {
            name: input.name,
            businessType: input.businessType,
            timezone: input.timezone,
            aiEnabled: resolvedAiEnabled,
            operationMode: resolvedOperationMode,
            aiMode: input.aiMode,
            aiSystemPrompt: input.aiSystemPrompt,
            aiBusinessGuardrails: input.aiBusinessGuardrails === null ? Prisma.DbNull : input.aiBusinessGuardrails,
            aiTemperature: input.aiTemperature,
            handoffThreshold: input.handoffThreshold,
          },
        });

        if (resolvedOperationMode !== undefined) {
          await tx.conversation.updateMany({
            where: {
              workspaceId,
              modeOverride: 'INHERIT',
              status: { not: 'CLOSED' },
            },
            data: {
              aiPaused: resolvedOperationMode === 'NORMAL_MODE',
            },
          });
        }

        return workspace;
      },
      { maxWait: 10000, timeout: 15000 },
    );

    if (resolvedOperationMode !== undefined) {
      await emitToWorkspace(workspaceId, 'workspace:mode_changed', {
        workspaceId,
        operationMode: updated.operationMode,
        aiEnabled: updated.aiEnabled,
        updatedAt: updated.updatedAt.toISOString(),
      });
    }

    return updated;
  }

  public async switchMode(workspaceId: string, input: SwitchWorkspaceModeInput) {
    const existing = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Workspace');
    }

    const aiEnabled = input.operationMode === 'AI_MODE';
    const inheritPaused = input.operationMode === 'NORMAL_MODE';

    const [updated] = await prisma.$transaction([
      prisma.workspace.update({
        where: { id: workspaceId },
        data: {
          operationMode: input.operationMode,
          aiEnabled,
        },
      }),
      prisma.conversation.updateMany({
        where: input.applyToAllConversations
          ? {
              workspaceId,
              status: { not: 'CLOSED' },
            }
          : {
              workspaceId,
              modeOverride: 'INHERIT',
              status: { not: 'CLOSED' },
            },
        data: input.applyToAllConversations
          ? {
              modeOverride: 'INHERIT',
              aiPaused: inheritPaused,
            }
          : {
              aiPaused: inheritPaused,
            },
      }),
    ]);

    await emitToWorkspace(workspaceId, 'workspace:mode_changed', {
      workspaceId,
      operationMode: updated.operationMode,
      aiEnabled: updated.aiEnabled,
      updatedAt: updated.updatedAt.toISOString(),
    });

    return updated;
  }

  public async listMembers(workspaceId: string) {
    return prisma.workspaceMember.findMany({
      where: { workspaceId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  public async addMember(workspaceId: string, input: AddMemberInput) {
    const user = await prisma.user.findUnique({
      where: { email: input.email },
      select: { id: true, name: true, email: true },
    });

    if (!user) {
      throw new NotFoundError('User with specified email');
    }

    const existing = await prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId,
          userId: user.id,
        },
      },
    });

    if (existing) {
      throw new ConflictError('User is already a member of this workspace');
    }

    return prisma.workspaceMember.create({
      data: {
        workspaceId,
        userId: user.id,
        role: input.role,
      },
      include: {
        user: {
          select: { id: true, name: true, email: true, avatarUrl: true },
        },
      },
    });
  }

  public async updateMemberRole(
    workspaceId: string,
    memberId: string,
    input: UpdateMemberRoleInput,
  ) {
    const member = await prisma.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
    });
    if (!member) {
      throw new NotFoundError('Workspace member');
    }

    return prisma.workspaceMember.update({
      where: { id: memberId },
      data: { role: input.role },
    });
  }

  public async removeMember(workspaceId: string, memberId: string) {
    const member = await prisma.workspaceMember.findFirst({
      where: { id: memberId, workspaceId },
    });
    if (!member) {
      throw new NotFoundError('Workspace member');
    }
    if (member.role === 'OWNER') {
      throw new ConflictError('Cannot remove workspace owner');
    }

    await prisma.workspaceMember.delete({
      where: { id: memberId },
    });
  }
}

export const workspacesService = new WorkspacesService();
