import crypto from 'node:crypto';
import {
  type AdapterActionInput,
  type AdapterActionResult,
  type AdapterContext,
  type ChannelAdapter,
  type NormalizedContentType,
  type OutboundSendResult,
  type UnifiedInboundMessage,
  type UnifiedOutboundMessage,
  type WebhookVerifyInput,
  type WebhookVerifyResult,
} from './types';
import { emitToWidgetVisitor } from '../realtime/widget.gateway';
import { BadRequestError } from '../utils/errors';

interface WebWidgetInboundPayload {
  messageId?: string;
  visitorId?: string;
  visitorName?: string;
  visitorEmail?: string;
  contentType?: NormalizedContentType;
  text?: string;
  mediaUrl?: string;
  mediaMimeType?: string;
  mediaFilename?: string;
  timestamp?: string;
}

export class WebWidgetAdapter implements ChannelAdapter {
  public readonly name = 'webwidget-native';

  public async verifyWebhook(
    input: WebhookVerifyInput,
    context?: AdapterContext,
  ): Promise<WebhookVerifyResult> {
    if (input.method === 'GET') {
      return { valid: true };
    }

    const widgetKey = input.headers['x-widget-key'];
    const providedKey = Array.isArray(widgetKey) ? widgetKey[0] : widgetKey;
    const expectedKey =
      typeof context?.config.widgetPublicKey === 'string'
        ? context.config.widgetPublicKey
        : undefined;

    if (expectedKey && providedKey !== expectedKey) {
      return { valid: false, reason: 'Invalid widget public key' };
    }

    return { valid: true };
  }

  public async parseInbound(
    payload: unknown,
    _context: AdapterContext,
  ): Promise<UnifiedInboundMessage[]> {
    if (!payload || typeof payload !== 'object') {
      throw new BadRequestError('Invalid web widget inbound payload');
    }

    const data = payload as WebWidgetInboundPayload;
    if (!data.visitorId) {
      throw new BadRequestError('visitorId is required for web widget messages');
    }

    const contentType: NormalizedContentType = data.contentType ?? 'TEXT';
    const text = (data.text ?? '').trim();

    if (!text && !data.mediaUrl) {
      return [];
    }

    return [
      {
        externalMessageId: data.messageId ?? `widget_${crypto.randomUUID()}`,
        channelType: 'WEB_WIDGET',
        contactExternalId: data.visitorId,
        contactName: data.visitorName,
        contactEmail: data.visitorEmail,
        contentType,
        text,
        mediaRemoteUrl: data.mediaUrl,
        mediaMimeType: data.mediaMimeType,
        mediaFilename: data.mediaFilename,
        timestamp: data.timestamp ? new Date(data.timestamp) : new Date(),
        rawPayload: payload as Record<string, unknown>,
      },
    ];
  }

  public async sendMessage(
    message: UnifiedOutboundMessage,
    context: AdapterContext,
  ): Promise<OutboundSendResult> {
    // This is a correlation ID, not a guarantee that a viewer saw the event.
    const key = message.metadata?.idempotencyKey;
    const externalMessageId = `widget_out_${typeof key === 'string' && key ? key : crypto.randomUUID()}`;

    await emitToWidgetVisitor(context.workspaceId, message.recipientExternalId, 'message:new', {
      id: externalMessageId,
      conversationId: message.conversationId,
      contentType: message.contentType,
      body: message.text,
      mediaUrl: message.mediaUrl ?? null,
      mediaMimeType: message.mediaMimeType ?? null,
      createdAt: new Date().toISOString(),
    });

    return {
      externalMessageId,
      accepted: true,
      delivered: false,
      rawResponse: { transport: 'socket.io-widget' },
    };
  }

  public async executeAction(
    action: AdapterActionInput,
    _context: AdapterContext,
  ): Promise<AdapterActionResult> {
    return {
      success: false,
      data: {
        message: `Action "${action.actionName}" is not supported on native web widget adapter`,
      },
    };
  }
}
