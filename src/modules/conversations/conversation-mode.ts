import type {
  ConversationModeOverride,
  WorkspaceOperationMode,
} from '@prisma/client';

export interface WorkspaceModeFields {
  operationMode: WorkspaceOperationMode;
  aiEnabled: boolean;
}

export interface ConversationModeFields {
  modeOverride: ConversationModeOverride;
  aiPaused: boolean;
}

export type EffectiveConversationMode = 'AI' | 'NORMAL';

export function isConversationAiActive(
  workspace: WorkspaceModeFields,
  conversation: ConversationModeFields,
): boolean {
  if (conversation.modeOverride === 'FORCE_NORMAL' || conversation.aiPaused) {
    return false;
  }
  if (conversation.modeOverride === 'FORCE_AI') {
    return true;
  }
  return workspace.operationMode === 'AI_MODE' && workspace.aiEnabled;
}

export function getEffectiveConversationMode(
  workspace: WorkspaceModeFields,
  conversation: ConversationModeFields,
): EffectiveConversationMode {
  return isConversationAiActive(workspace, conversation) ? 'AI' : 'NORMAL';
}
