import { env } from '../config/env';
import { verifyHmacSha256 } from '../utils/crypto';
import { asProviderMessageId, readMetaSendResponse } from './outbound-provider-evidence';
import {
  OutboundProviderError,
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

interface InstagramMessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    attachments?: Array<{
      type?: 'image' | 'video' | 'audio' | 'file' | string;
      payload?: { url?: string };
    }>;
  };
}

interface InstagramWebhookPayload {
  entry?: Array<{
    id?: string;
    messaging?: InstagramMessagingEvent[];
  }>;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  key: string,
): string | undefined {
  const val = headers[key] ?? headers[key.toLowerCase()];
  return Array.isArray(val) ? val[0] : val;
}

function getQuery(
  query: Record<string, string | string[] | undefined>,
  key: string,
): string | undefined {
  const val = query[key];
  return Array.isArray(val) ? val[0] : val;
}

export class InstagramNativeAdapter implements ChannelAdapter {
  public readonly name = 'instagram-native';

  public async verifyWebhook(
    input: WebhookVerifyInput,
    context?: AdapterContext,
  ): Promise<WebhookVerifyResult> {
    if (input.method === 'GET') {
      const mode = getQuery(input.query, 'hub.mode');
      const token = getQuery(input.query, 'hub.verify_token');
      const challenge = getQuery(input.query, 'hub.challenge');

      const expectedToken =
        (typeof context?.config.verifyToken === 'string' && context.config.verifyToken) ||
        env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;

      if (mode === 'subscribe' && expectedToken && token === expectedToken && challenge) {
        return { valid: true, challengeResponse: challenge };
      }

      return { valid: false, reason: 'Instagram webhook verification challenge failed' };
    }

    const appSecret =
      (typeof context?.config.appSecret === 'string' && context.config.appSecret) ||
      env.META_APP_SECRET;

    if (!appSecret) {
      return { valid: true };
    }

    const signature = getHeader(input.headers, 'x-hub-signature-256') ?? '';
    const valid = verifyHmacSha256(input.rawBody, signature, appSecret, 'sha256=');
    return valid
      ? { valid: true }
      : { valid: false, reason: 'Invalid X-Hub-Signature-256 header' };
  }

  public async parseInbound(
    payload: unknown,
    _context: AdapterContext,
  ): Promise<UnifiedInboundMessage[]> {
    const body = payload as InstagramWebhookPayload;
    const messages: UnifiedInboundMessage[] = [];

    for (const entry of body.entry ?? []) {
      for (const event of entry.messaging ?? []) {
        if (!event.message || event.message.is_echo || !event.sender?.id) {
          continue;
        }

        const firstAttachment = event.message.attachments?.[0];
        let contentType: NormalizedContentType = 'TEXT';
        let mediaRemoteUrl: string | undefined;

        if (firstAttachment?.payload?.url) {
          mediaRemoteUrl = firstAttachment.payload.url;
          if (firstAttachment.type === 'image') contentType = 'IMAGE';
          else if (firstAttachment.type === 'audio') contentType = 'AUDIO';
          else if (firstAttachment.type === 'video') contentType = 'VIDEO';
          else contentType = 'DOCUMENT';
        }

        const text =
          event.message.text ??
          (contentType !== 'TEXT' ? `[${contentType.toLowerCase()}]` : '');

        if (!text && !mediaRemoteUrl) {
          continue;
        }

        messages.push({
          externalMessageId: event.message.mid ?? `ig_${Date.now()}`,
          channelType: 'INSTAGRAM',
          externalAccountId: event.recipient?.id ?? entry.id,
          contactExternalId: event.sender.id,
          contentType,
          text,
          mediaRemoteUrl,
          timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
          rawPayload: event as unknown as Record<string, unknown>,
        });
      }
    }

    return messages;
  }

  public async sendMessage(
    message: UnifiedOutboundMessage,
    context: AdapterContext,
  ): Promise<OutboundSendResult> {
    const accessToken =
      typeof context.config.accessToken === 'string' ? context.config.accessToken : '';
    const igAccountId =
      (typeof context.config.igAccountId === 'string' && context.config.igAccountId) ||
      context.externalAccountId ||
      'me';

    if (!accessToken) {
      throw new OutboundProviderError('PERMANENT', 'META_CHANNEL_CONFIGURATION_MISSING');
    }
    if (!message.recipientExternalId.trim()) {
      throw new OutboundProviderError('PERMANENT', 'META_RECIPIENT_MISSING');
    }

    const messagePayload: Record<string, unknown> =
      message.contentType !== 'TEXT' && message.mediaUrl
        ? {
            attachment: {
              type:
                message.contentType === 'IMAGE'
                  ? 'image'
                  : message.contentType === 'AUDIO'
                    ? 'audio'
                    : message.contentType === 'VIDEO'
                      ? 'video'
                      : 'file',
              payload: { url: message.mediaUrl, is_reusable: true },
            },
          }
        : { text: message.text };

    const response = await fetch(
      `https://graph.facebook.com/v21.0/${igAccountId}/messages`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          recipient: { id: message.recipientExternalId },
          message: messagePayload,
        }),
      },
    );

    const data = await readMetaSendResponse(response);
    const externalMessageId = asProviderMessageId(data.message_id);
    if (!externalMessageId) {
      throw new OutboundProviderError('UNCERTAIN', 'META_RECEIPT_UNCONFIRMED');
    }
    return { externalMessageId, accepted: true, delivered: false };
  }

  public async executeAction(
    action: AdapterActionInput,
    _context: AdapterContext,
  ): Promise<AdapterActionResult> {
    return {
      success: false,
      data: {
        message: `Action "${action.actionName}" is not implemented on Instagram native adapter`,
      },
    };
  }
}
