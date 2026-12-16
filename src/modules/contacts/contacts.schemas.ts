import { z } from 'zod';

export const listContactsQuerySchema = z.object({
  search: z.string().trim().optional(),
  channelType: z.enum(['WEB_WIDGET', 'WHATSAPP', 'INSTAGRAM', 'EMAIL', 'CUSTOM']).optional(),
  tag: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().optional(),
});

export const updateContactSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  avatarUrl: z.string().url().nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type ListContactsQuery = z.infer<typeof listContactsQuerySchema>;
export type UpdateContactInput = z.infer<typeof updateContactSchema>;
