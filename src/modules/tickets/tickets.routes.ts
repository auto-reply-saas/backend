import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import { authenticate, requireWorkspaceMember } from '../auth/auth.middleware';
import {
  createTicketSchema,
  listTicketsQuerySchema,
  updateTicketSchema,
} from './tickets.schemas';
import { ticketsService } from './tickets.service';

export async function ticketRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.get('/:workspaceId/tickets', async (request, reply) => {
    const parsed = listTicketsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError('Invalid tickets query', parsed.error.flatten());
    }
    const result = await ticketsService.list(request.workspaceMember!.workspaceId, parsed.data);
    return reply.send(result);
  });

  fastify.post('/:workspaceId/tickets', async (request, reply) => {
    const parsed = createTicketSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid ticket payload', parsed.error.flatten());
    }
    const ticket = await ticketsService.create(
      request.workspaceMember!.workspaceId,
      parsed.data,
      'AGENT',
    );
    return reply.code(201).send({ ticket });
  });

  fastify.get<{ Params: { workspaceId: string; ticketId: string } }>(
    '/:workspaceId/tickets/:ticketId',
    async (request, reply) => {
      const ticket = await ticketsService.getById(
        request.workspaceMember!.workspaceId,
        request.params.ticketId,
      );
      return reply.send({ ticket });
    },
  );

  fastify.patch<{ Params: { workspaceId: string; ticketId: string } }>(
    '/:workspaceId/tickets/:ticketId',
    async (request, reply) => {
      const parsed = updateTicketSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid ticket update payload', parsed.error.flatten());
      }
      const ticket = await ticketsService.update(
        request.workspaceMember!.workspaceId,
        request.params.ticketId,
        parsed.data,
      );
      return reply.send({ ticket });
    },
  );
}
