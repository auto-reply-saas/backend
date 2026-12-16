import { z } from 'zod';

export const listMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

export const sendAgentMessageSchema = z.object({
  contentType: z
    .enum(['TEXT', 'IMAGE', 'AUDIO', 'VIDEO', 'DOCUMENT'])
    .default('TEXT'),
  body: z.string().min(1).max(10000),
  mediaUrl: z.string().url().optional(),
  mediaPublicId: z.string().optional(),
  mediaMimeType: z.string().optional(),
  mediaFilename: z.string().optional(),
  pauseAi: z.boolean().default(true),
});

export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;
export type SendAgentMessageInput = z.infer<typeof sendAgentMessageSchema>;
