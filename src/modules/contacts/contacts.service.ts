import type { ChannelType, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { NotFoundError } from '../../utils/errors';
import type { ListContactsQuery, UpdateContactInput } from './contacts.schemas';

export class ContactsService {
  public async upsertFromInbound(params: {
    workspaceId: string;
    channelType: ChannelType;
    externalId: string;
    name?: string;
    email?: string;
    phone?: string;
    avatarUrl?: string;
  }) {
    return prisma.contact.upsert({
      where: {
        workspaceId_channelType_externalId: {
          workspaceId: params.workspaceId,
          channelType: params.channelType,
          externalId: params.externalId,
        },
      },
      create: {
        workspaceId: params.workspaceId,
        channelType: params.channelType,
        externalId: params.externalId,
        name: params.name,
        email: params.email,
        phone: params.phone,
        avatarUrl: params.avatarUrl,
      },
      update: {
        ...(params.name ? { name: params.name } : {}),
        ...(params.email ? { email: params.email } : {}),
        ...(params.phone ? { phone: params.phone } : {}),
        ...(params.avatarUrl ? { avatarUrl: params.avatarUrl } : {}),
      },
    });
  }

  public async list(workspaceId: string, query: ListContactsQuery) {
    const where: Prisma.ContactWhereInput = {
      workspaceId,
      ...(query.channelType ? { channelType: query.channelType } : {}),
      ...(query.tag ? { tags: { has: query.tag } } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
              { phone: { contains: query.search, mode: 'insensitive' } },
              { externalId: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const items = await prisma.contact.findMany({
      where,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      orderBy: { updatedAt: 'desc' },
    });

    const hasMore = items.length > query.limit;
    const contacts = hasMore ? items.slice(0, query.limit) : items;
    const nextCursor = hasMore ? contacts[contacts.length - 1]?.id ?? null : null;

    return { contacts, nextCursor };
  }

  public async getById(workspaceId: string, contactId: string) {
    const contact = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId },
      include: {
        conversations: {
          orderBy: { lastMessageAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!contact) {
      throw new NotFoundError('Contact');
    }

    return contact;
  }

  public async update(workspaceId: string, contactId: string, input: UpdateContactInput) {
    const existing = await prisma.contact.findFirst({
      where: { id: contactId, workspaceId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Contact');
    }

    return prisma.contact.update({
      where: { id: contactId },
      data: {
        name: input.name,
        email: input.email,
        phone: input.phone,
        avatarUrl: input.avatarUrl,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        metadata: input.metadata as Prisma.InputJsonValue | undefined,
      },
    });
  }
}

export const contactsService = new ContactsService();
