import type { MessageSenderType, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { emitToWorkspace } from '../../realtime/dashboard.gateway';
import { NotFoundError } from '../../utils/errors';
import type {
  CreateTicketInput,
  ListTicketsQuery,
  UpdateTicketInput,
} from './tickets.schemas';

export class TicketsService {
  public async create(
    workspaceId: string,
    input: CreateTicketInput,
    createdByType: MessageSenderType = 'AGENT',
  ) {
    const conversation = await prisma.conversation.findFirst({
      where: { id: input.conversationId, workspaceId },
      select: { id: true },
    });

    if (!conversation) {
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

    const ticket = await prisma.$transaction(async (tx) => {
      const lastTicket = await tx.ticket.findFirst({
        where: { workspaceId },
        orderBy: { ticketNumber: 'desc' },
        select: { ticketNumber: true },
      });

      const nextNumber = (lastTicket?.ticketNumber ?? 0) + 1;

      return tx.ticket.create({
        data: {
          workspaceId,
          conversationId: input.conversationId,
          ticketNumber: nextNumber,
          title: input.title,
          description: input.description,
          priority: input.priority,
          assignedToId: input.assignedToId,
          createdByType,
          tags: input.tags,
        },
        include: {
          assignedTo: {
            include: {
              user: { select: { id: true, name: true, email: true, avatarUrl: true } },
            },
          },
        },
      });
    });

    await emitToWorkspace(workspaceId, 'ticket:created', { ticket });
    return ticket;
  }

  public async list(workspaceId: string, query: ListTicketsQuery) {
    const where: Prisma.TicketWhereInput = {
      workspaceId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.priority ? { priority: query.priority } : {}),
      ...(query.assignedToId ? { assignedToId: query.assignedToId } : {}),
      ...(query.conversationId ? { conversationId: query.conversationId } : {}),
    };

    const items = await prisma.ticket.findMany({
      where,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'desc' }],
      include: {
        conversation: {
          select: {
            id: true,
            status: true,
            contact: { select: { id: true, name: true, email: true, phone: true } },
            channel: { select: { id: true, type: true, name: true } },
          },
        },
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    const hasMore = items.length > query.limit;
    const tickets = hasMore ? items.slice(0, query.limit) : items;
    const nextCursor = hasMore ? tickets[tickets.length - 1]?.id ?? null : null;

    return { tickets, nextCursor };
  }

  public async getById(workspaceId: string, ticketId: string) {
    const ticket = await prisma.ticket.findFirst({
      where: { id: ticketId, workspaceId },
      include: {
        conversation: {
          include: { contact: true, channel: true },
        },
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    if (!ticket) {
      throw new NotFoundError('Ticket');
    }

    return ticket;
  }

  public async update(workspaceId: string, ticketId: string, input: UpdateTicketInput) {
    const existing = await prisma.ticket.findFirst({
      where: { id: ticketId, workspaceId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Ticket');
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

    const isResolved = input.status === 'RESOLVED' || input.status === 'CLOSED';

    const ticket = await prisma.ticket.update({
      where: { id: ticketId },
      data: {
        title: input.title,
        description: input.description,
        priority: input.priority,
        status: input.status,
        assignedToId: input.assignedToId,
        tags: input.tags,
        ...(isResolved ? { resolvedAt: new Date() } : {}),
      },
      include: {
        assignedTo: {
          include: {
            user: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    await emitToWorkspace(workspaceId, 'ticket:updated', { ticket });
    return ticket;
  }
}

export const ticketsService = new TicketsService();
