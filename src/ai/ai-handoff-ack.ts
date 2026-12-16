import type { ConversationModeFields, WorkspaceModeFields } from '../modules/conversations/conversation-mode';
import { isConversationAiActive } from '../modules/conversations/conversation-mode';

type AckMessage = { aiReplyToMessageId: string | null; metadata: unknown };
type ConversationState = ConversationModeFields & { status: string };
function acknowledgement(message: AckMessage): Record<string, unknown> | null {
  if (!message.aiReplyToMessageId || !message.metadata || typeof message.metadata !== 'object' || Array.isArray(message.metadata)) {
    return null;
  }
  const meta = message.metadata as Record<string, unknown>;
  if (!Object.hasOwn(meta, 'aiHandoffAck')) return null;
  const value = meta.aiHandoffAck;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function hasLinkedAiHandoffAck(message: AckMessage): boolean {
  return acknowledgement(message) !== null;
}

export function isAiOutboundAllowed(
  message: AckMessage, workspace: WorkspaceModeFields, conversation: ConversationState,
): boolean {
  const ack = acknowledgement(message);
  if (!ack) return isConversationAiActive(workspace, conversation);
  // Normal automated replies still obey the ordinary mode gate. This one
  // acknowledgement is the reply to the handoff, not a new AI reply.
  return conversation.status === 'HUMAN_REQUIRED' && conversation.modeOverride === 'FORCE_NORMAL' &&
    conversation.aiPaused && ack.operationMode === workspace.operationMode && ack.aiEnabled === workspace.aiEnabled;
}
