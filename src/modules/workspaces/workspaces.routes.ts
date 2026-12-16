import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import {
  authenticate,
  requireWorkspaceMember,
  requireWorkspaceRole,
} from '../auth/auth.middleware';
import {
  addMemberSchema,
  createWorkspaceSchema,
  switchWorkspaceModeSchema,
  updateMemberRoleSchema,
  updateWorkspaceSchema,
} from './workspaces.schemas';
import { workspacesService } from './workspaces.service';

export async function workspaceRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);

  fastify.get('/', async (request, reply) => {
    const workspaces = await workspacesService.listForUser(request.user.userId);
    return reply.send({ workspaces });
  });

  fastify.post('/', async (request, reply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid workspace payload', parsed.error.flatten());
    }
    const workspace = await workspacesService.create(request.user.userId, parsed.data);
    return reply.code(201).send({ workspace });
  });

  fastify.get(
    '/:workspaceId',
    { preHandler: [requireWorkspaceMember] },
    async (request, reply) => {
      const workspace = await workspacesService.getById(request.workspaceMember!.workspaceId);
      return reply.send({ workspace });
    },
  );

  fastify.patch(
    '/:workspaceId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = updateWorkspaceSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid workspace update payload', parsed.error.flatten());
      }
      const workspace = await workspacesService.update(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.send({ workspace });
    },
  );

  fastify.patch(
    '/:workspaceId/mode',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = switchWorkspaceModeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid workspace mode payload', parsed.error.flatten());
      }
      const workspace = await workspacesService.switchMode(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.send({ workspace });
    },
  );

  fastify.get(
    '/:workspaceId/members',
    { preHandler: [requireWorkspaceMember] },
    async (request, reply) => {
      const members = await workspacesService.listMembers(request.workspaceMember!.workspaceId);
      return reply.send({ members });
    },
  );

  fastify.post(
    '/:workspaceId/members',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = addMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid member payload', parsed.error.flatten());
      }
      const member = await workspacesService.addMember(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.code(201).send({ member });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; memberId: string } }>(
    '/:workspaceId/members/:memberId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = updateMemberRoleSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid role payload', parsed.error.flatten());
      }
      const member = await workspacesService.updateMemberRole(
        request.workspaceMember!.workspaceId,
        request.params.memberId,
        parsed.data,
      );
      return reply.send({ member });
    },
  );

  fastify.delete<{ Params: { workspaceId: string; memberId: string } }>(
    '/:workspaceId/members/:memberId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      await workspacesService.removeMember(
        request.workspaceMember!.workspaceId,
        request.params.memberId,
      );
      return reply.code(204).send();
    },
  );
}
