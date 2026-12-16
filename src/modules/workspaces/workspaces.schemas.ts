import { z } from 'zod';
import { businessGuardrailsSchema } from '../../ai/business-guardrails';

export const createWorkspaceSchema = z.object({
  name: z.string().min(2).max(100),
  businessType: z.string().max(100).optional(),
  timezone: z.string().max(64).optional(),
});

export const updateWorkspaceSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  businessType: z.string().max(100).nullable().optional(),
  timezone: z.string().max(64).optional(),
  aiEnabled: z.boolean().optional(),
  operationMode: z.enum(['AI_MODE', 'NORMAL_MODE']).optional(),
  aiMode: z.enum(['FAST_GROQ', 'SMART_OPENAI']).optional(),
  aiSystemPrompt: z.string().max(8000).nullable().optional(),
  aiBusinessGuardrails: businessGuardrailsSchema.nullable().optional(),
  aiTemperature: z.number().min(0).max(1).optional(),
  handoffThreshold: z.number().min(0).max(1).optional(),
});

export const switchWorkspaceModeSchema = z.object({
  operationMode: z.enum(['AI_MODE', 'NORMAL_MODE']),
  applyToAllConversations: z.boolean().optional().default(false),
});

export const addMemberSchema = z.object({
  email: z.string().email().toLowerCase(),
  role: z.enum(['ADMIN', 'AGENT']).default('AGENT'),
});

export const updateMemberRoleSchema = z.object({
  role: z.enum(['ADMIN', 'AGENT']),
});

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;
export type SwitchWorkspaceModeInput = z.infer<typeof switchWorkspaceModeSchema>;
export type AddMemberInput = z.infer<typeof addMemberSchema>;
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleSchema>;
