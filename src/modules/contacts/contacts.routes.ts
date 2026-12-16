import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import { authenticate, requireWorkspaceMember } from '../auth/auth.middleware';
import { listContactsQuerySchema, updateContactSchema } from './contacts.schemas';
import { contactsService } from './contacts.service';

export async function contactRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.get('/:workspaceId/contacts', async (request, reply) => {
    const parsed = listContactsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError('Invalid contacts query', parsed.error.flatten());
    }
    const result = await contactsService.list(request.workspaceMember!.workspaceId, parsed.data);
    return reply.send(result);
  });

  fastify.get<{ Params: { workspaceId: string; contactId: string } }>(
    '/:workspaceId/contacts/:contactId',
    async (request, reply) => {
      const contact = await contactsService.getById(
        request.workspaceMember!.workspaceId,
        request.params.contactId,
      );
      return reply.send({ contact });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; contactId: string } }>(
    '/:workspaceId/contacts/:contactId',
    async (request, reply) => {
      const parsed = updateContactSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid contact update payload', parsed.error.flatten());
      }
      const contact = await contactsService.update(
        request.workspaceMember!.workspaceId,
        request.params.contactId,
        parsed.data,
      );
      return reply.send({ contact });
    },
  );
}
