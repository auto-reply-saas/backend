export type NormalizedChannelType =
  | 'WEB_WIDGET'
  | 'WHATSAPP'
  | 'INSTAGRAM'
  | 'EMAIL'
  | 'CUSTOM';

export type NormalizedProviderType = 'NATIVE' | 'COMPOSIO';

export type NormalizedContentType =
  | 'TEXT'
  | 'IMAGE'
  | 'AUDIO'
  | 'VIDEO'
  | 'DOCUMENT';

export interface AdapterContext {
  channelId: string;
  workspaceId: string;
  channelType: NormalizedChannelType;
  provider: NormalizedProviderType;
  externalAccountId: string | null;
  config: Record<string, unknown>;
}

export interface WebhookVerifyInput {
  method: 'GET' | 'POST';
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, string | string[] | undefined>;
  rawBody: string | Buffer;
}

export interface WebhookVerifyResult {
  valid: boolean;
  challengeResponse?: string;
  reason?: string;
}

export interface UnifiedInboundMessage {
  externalMessageId: string;
  channelType: NormalizedChannelType;
  externalAccountId?: string;
  contactExternalId: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  contactAvatarUrl?: string;
  contentType: NormalizedContentType;
  text: string;
  mediaRemoteUrl?: string;
  mediaMimeType?: string;
  mediaAuthHeaders?: Record<string, string>;
  mediaFilename?: string;
  timestamp: Date;
  rawPayload: Record<string, unknown>;
}

export interface UnifiedOutboundMessage {
  conversationId: string;
  recipientExternalId: string;
  contentType: NormalizedContentType;
  text: string;
  mediaUrl?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  replyToExternalMessageId?: string;
  metadata?: Record<string, unknown>;
}

export type OutboundProviderDisposition = 'TRANSIENT' | 'PERMANENT' | 'UNCERTAIN';

export class OutboundProviderError extends Error {
  constructor(
    public readonly disposition: OutboundProviderDisposition,
    public readonly reasonCode: string,
    safeMessage = reasonCode,
  ) {
    super(safeMessage);
    this.name = 'OutboundProviderError';
  }
}

export interface OutboundSendResult {
  externalMessageId: string;
  /** True only when the provider explicitly confirmed acceptance. */
  accepted?: boolean;
  /** True only when customer delivery is confirmed, not merely accepted. */
  delivered: boolean;
  rawResponse?: Record<string, unknown>;
}

export interface AdapterActionInput {
  actionName: string;
  params: Record<string, unknown>;
  entityId?: string;
}

export interface AdapterActionResult {
  success: boolean;
  data: Record<string, unknown>;
}

export interface ChannelAdapter {
  readonly name: string;
  verifyWebhook(
    input: WebhookVerifyInput,
    context?: AdapterContext,
  ): Promise<WebhookVerifyResult>;
  parseInbound(
    payload: unknown,
    context: AdapterContext,
  ): Promise<UnifiedInboundMessage[]>;
  sendMessage(
    message: UnifiedOutboundMessage,
    context: AdapterContext,
  ): Promise<OutboundSendResult>;
  executeAction(
    action: AdapterActionInput,
    context: AdapterContext,
  ): Promise<AdapterActionResult>;
}
