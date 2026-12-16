import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import { authenticate, requireWorkspaceMember } from '../auth/auth.middleware';
import {
  copilotSuggestionSchema,
  handoffConversationSchema,
  listConversationsQuerySchema,
  switchConversationModeSchema,
  updateConversationSchema,
} from './conversations.schemas';
import { conversationsService } from './conversations.service';
import { copilotService } from './copilot.service';

export async function conversationRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.post<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/copilot/suggestion',
    { bodyLimit: 4096 },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const parsed = copilotSuggestionSchema.safeParse(request.body === undefined ? {} : request.body);
      if (!parsed.success) throw new ValidationError('Invalid Copilot request', parsed.error.flatten());
      const result = await copilotService.suggest({
        workspaceId: request.workspaceMember!.workspaceId,
        userId: request.workspaceMember!.userId,
        conversationId: request.params.conversationId,
        instructions: parsed.data.instructions,
      });
      return reply.send(result);
    },
  );

  fastify.get('/:workspaceId/conversations', async (request, reply) => {
    const parsed = listConversationsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError('Invalid conversations query', parsed.error.flatten());
    }
    const result = await conversationsService.list(
      request.workspaceMember!.workspaceId,
      parsed.data,
    );
    return reply.send(result);
  });

  fastify.get<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId',
    async (request, reply) => {
      const conversation = await conversationsService.getById(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
      );
      return reply.send({ conversation });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId',
    async (request, reply) => {
      const parsed = updateConversationSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid conversation update payload', parsed.error.flatten());
      }
      const conversation = await conversationsService.update(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
        parsed.data,
      );
      return reply.send({ conversation });
    },
  );

  fastify.post<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/handoff',
    async (request, reply) => {
      const parsed = handoffConversationSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid handoff payload', parsed.error.flatten());
      }
      const conversation = await conversationsService.handoffToHuman(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
        parsed.data,
      );
      return reply.send({ conversation });
    },
  );

  fastify.post<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/resume-ai',
    async (request, reply) => {
      const conversation = await conversationsService.resumeAi(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
      );
      return reply.send({ conversation });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/mode',
    async (request, reply) => {
      const parsed = switchConversationModeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid conversation mode payload', parsed.error.flatten());
      }
      const conversation = await conversationsService.switchMode(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
        parsed.data,
      );
      return reply.send({ conversation });
    },
  );
}
