import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import {
  authenticate,
  requireWorkspaceMember,
  requireWorkspaceRole,
} from '../auth/auth.middleware';
import {
  createChannelSchema,
  initiateComposioSchema,
  syncComposioSchema,
  updateChannelSchema,
} from './channels.schemas';
import { channelsService } from './channels.service';

export async function channelRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.get('/:workspaceId/channels', async (request, reply) => {
    const channels = await channelsService.list(request.workspaceMember!.workspaceId);
    return reply.send({ channels });
  });

  fastify.post(
    '/:workspaceId/channels',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = createChannelSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid channel payload', parsed.error.flatten());
      }
      const channel = await channelsService.create(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.code(201).send({ channel });
    },
  );

  fastify.post(
    '/:workspaceId/channels/composio/initiate',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = initiateComposioSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid Composio initiate payload', parsed.error.flatten());
      }
      const result = await channelsService.initiateComposioConnect(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.send(result);
    },
  );

  fastify.post(
    '/:workspaceId/channels/composio/sync',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = syncComposioSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid Composio sync payload', parsed.error.flatten());
      }
      const channel = await channelsService.syncComposioConnection(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.send({ channel });
    },
  );

  fastify.get<{ Params: { workspaceId: string; channelId: string } }>(
    '/:workspaceId/channels/:channelId',
    async (request, reply) => {
      const channel = await channelsService.getById(
        request.workspaceMember!.workspaceId,
        request.params.channelId,
      );
      return reply.send({ channel });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; channelId: string } }>(
    '/:workspaceId/channels/:channelId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = updateChannelSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid channel update payload', parsed.error.flatten());
      }
      const channel = await channelsService.update(
        request.workspaceMember!.workspaceId,
        request.params.channelId,
        parsed.data,
      );
      return reply.send({ channel });
    },
  );

  fastify.delete<{ Params: { workspaceId: string; channelId: string } }>(
    '/:workspaceId/channels/:channelId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      await channelsService.remove(
        request.workspaceMember!.workspaceId,
        request.params.channelId,
      );
      return reply.code(204).send();
    },
  );
}
