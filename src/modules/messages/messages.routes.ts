import type { FastifyInstance } from 'fastify';
import { BadRequestError, ValidationError } from '../../utils/errors';
import { authenticate, requireWorkspaceMember } from '../auth/auth.middleware';
import { listMessagesQuerySchema, sendAgentMessageSchema } from './messages.schemas';
import { messagesService } from './messages.service';

export async function messageRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.get<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/messages',
    async (request, reply) => {
      const parsed = listMessagesQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid messages query', parsed.error.flatten());
      }
      const result = await messagesService.listByConversation(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
        parsed.data,
      );
      return reply.send(result);
    },
  );

  fastify.post<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/messages',
    async (request, reply) => {
      const parsed = sendAgentMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid message payload', parsed.error.flatten());
      }
      const message = await messagesService.sendAgentMessage(
        request.workspaceMember!.workspaceId,
        request.params.conversationId,
        request.user.userId,
        parsed.data,
      );
      return reply.code(201).send({ message });
    },
  );

  fastify.post<{ Params: { workspaceId: string; conversationId: string } }>(
    '/:workspaceId/conversations/:conversationId/messages/upload',
    async (request, reply) => {
      const file = await request.file();
      if (!file) {
        throw new BadRequestError('Multipart file upload is required');
      }

      const buffer = await file.toBuffer();
      const fields = file.fields as Record<string, { value?: string } | undefined>;
      const caption = fields.caption?.value;
      const pauseAi = fields.pauseAi?.value !== 'false';

      const message = await messagesService.uploadMediaAndSend({
        workspaceId: request.workspaceMember!.workspaceId,
        conversationId: request.params.conversationId,
        senderUserId: request.user.userId,
        buffer,
        mimeType: file.mimetype,
        filename: file.filename,
        caption,
        pauseAi,
      });

      return reply.code(201).send({ message });
    },
  );
}
