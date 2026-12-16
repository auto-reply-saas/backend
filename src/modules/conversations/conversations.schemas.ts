import { z } from 'zod';

export const listConversationsQuerySchema = z.object({
  status: z
    .enum(['OPEN', 'AI_HANDLED', 'HUMAN_REQUIRED', 'RESOLVED', 'CLOSED'])
    .optional(),
  channelType: z.enum(['WEB_WIDGET', 'WHATSAPP', 'INSTAGRAM', 'EMAIL', 'CUSTOM']).optional(),
  assignedToId: z.string().optional(),
  aiPaused: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  effectiveMode: z.enum(['AI', 'NORMAL']).optional(),
  search: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().optional(),
});

export const updateConversationSchema = z.object({
  status: z
    .enum(['OPEN', 'AI_HANDLED', 'HUMAN_REQUIRED', 'RESOLVED', 'CLOSED'])
    .optional(),
  aiPaused: z.boolean().optional(),
  modeOverride: z.enum(['INHERIT', 'FORCE_AI', 'FORCE_NORMAL']).optional(),
  assignedToId: z.string().nullable().optional(),
  subject: z.string().max(200).nullable().optional(),
  markRead: z.boolean().optional(),
});

export const handoffConversationSchema = z.object({
  assignedToId: z.string().optional(),
  reason: z.string().max(500).optional(),
});

export const switchConversationModeSchema = z.object({
  mode: z.enum(['AI', 'NORMAL']),
});

export const copilotSuggestionSchema = z.object({
  instructions: z.string().trim().min(1).max(500).optional(),
}).strict();

export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type UpdateConversationInput = z.infer<typeof updateConversationSchema>;
export type HandoffConversationInput = z.infer<typeof handoffConversationSchema>;
export type SwitchConversationModeInput = z.infer<typeof switchConversationModeSchema>;
