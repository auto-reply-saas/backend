import { z } from 'zod';

export const createTextKnowledgeSchema = z.object({
  title: z.string().min(2).max(200),
  sourceType: z.enum(['TEXT', 'URL', 'FAQ']).default('TEXT'),
  content: z.string().min(10).max(200000),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export const searchKnowledgeSchema = z.object({
  query: z.string().min(2).max(1000),
  topK: z.coerce.number().int().min(1).max(20).default(5),
});

export type CreateTextKnowledgeInput = z.infer<typeof createTextKnowledgeSchema>;
export type SearchKnowledgeInput = z.infer<typeof searchKnowledgeSchema>;
