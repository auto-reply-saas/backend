import type { WorkspaceRole } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import '@fastify/jwt';
import { prisma } from '../../config/db';
import { ForbiddenError, UnauthorizedError } from '../../utils/errors';

export interface JwtUserPayload {
  userId: string;
  email: string;
}

export interface WorkspaceMemberContext {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtUserPayload;
    user: JwtUserPayload;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    workspaceMember?: WorkspaceMemberContext;
    rawBody?: Buffer;
  }
}

export async function authenticate(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw new UnauthorizedError('Invalid or missing authentication token');
  }
}

export function resolveWorkspaceId(request: FastifyRequest): string {
  const params = request.params as Record<string, string | undefined>;
  const headerVal = request.headers['x-workspace-id'];
  const fromHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const workspaceId = params.workspaceId ?? fromHeader;

  if (!workspaceId) {
    throw new ForbiddenError('Workspace context is required (params.workspaceId or x-workspace-id header)');
  }

  return workspaceId;
}

export async function requireWorkspaceMember(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  if (!request.user?.userId) {
    throw new UnauthorizedError('Authentication required');
  }

  const workspaceId = resolveWorkspaceId(request);
  const membership = await prisma.workspaceMember.findUnique({
    where: {
      workspaceId_userId: {
        workspaceId,
        userId: request.user.userId,
      },
    },
    select: {
      id: true,
      workspaceId: true,
      userId: true,
      role: true,
    },
  });

  if (!membership) {
    throw new ForbiddenError('You do not have access to this workspace');
  }

  request.workspaceMember = membership;
}

export function requireWorkspaceRole(allowedRoles: WorkspaceRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!request.workspaceMember) {
      await requireWorkspaceMember(request, reply);
    }

    if (!request.workspaceMember || !allowedRoles.includes(request.workspaceMember.role)) {
      throw new ForbiddenError(
        `Requires one of the following workspace roles: ${allowedRoles.join(', ')}`,
      );
    }
  };
}
