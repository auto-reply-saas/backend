import { z } from 'zod';

export const createChannelSchema = z.object({
  type: z.enum(['WEB_WIDGET', 'WHATSAPP', 'INSTAGRAM', 'EMAIL', 'CUSTOM']),
  provider: z.enum(['NATIVE', 'COMPOSIO']).default('NATIVE'),
  name: z.string().min(2).max(100),
  externalAccountId: z.string().max(200).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export const updateChannelSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  provider: z.enum(['NATIVE', 'COMPOSIO']).optional(),
  externalAccountId: z.string().max(200).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  isActive: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const composioChannelTypeSchema = z.enum([
  'WHATSAPP',
  'INSTAGRAM',
  'EMAIL',
  'COMPOSIO_APP',
  'CUSTOM',
]);

export const initiateComposioSchema = z.object({
  toolkit: z.string().min(1).max(80),
  channelType: composioChannelTypeSchema.default('COMPOSIO_APP'),
  displayName: z.string().min(1).max(100).optional(),
  redirectUrl: z.string().url(),
});

export const syncComposioSchema = z.object({
  connectionId: z.string().max(200).optional(),
  toolkit: z.string().max(80).optional(),
  channelType: composioChannelTypeSchema.optional(),
  displayName: z.string().max(100).optional(),
});

export type CreateChannelInput = z.infer<typeof createChannelSchema>;
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;
export type InitiateComposioInput = z.infer<typeof initiateComposioSchema>;
export type SyncComposioInput = z.infer<typeof syncComposioSchema>;
