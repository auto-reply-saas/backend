import { env } from '../config/env';
import { verifyHmacSha256 } from '../utils/crypto';
import { asProviderMessageId, readMetaSendResponse, readResponseObject } from './outbound-provider-evidence';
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

interface WhatsAppMediaDescriptor {
  id: string;
  mime_type?: string;
  filename?: string;
}

interface WhatsAppIncomingMessage {
  id: string;
  from: string;
  timestamp: string;
  type: 'text' | 'image' | 'audio' | 'voice' | 'video' | 'document' | string;
  text?: { body: string };
  image?: WhatsAppMediaDescriptor & { caption?: string };
  audio?: WhatsAppMediaDescriptor;
  voice?: WhatsAppMediaDescriptor;
  video?: WhatsAppMediaDescriptor & { caption?: string };
  document?: WhatsAppMediaDescriptor & { caption?: string };
}

interface WhatsAppWebhookPayload {
  entry?: Array<{
    changes?: Array<{
      value?: {
        metadata?: {
          phone_number_id?: string;
          display_phone_number?: string;
        };
        contacts?: Array<{
          wa_id: string;
          profile?: { name?: string };
        }>;
        messages?: WhatsAppIncomingMessage[];
      };
    }>;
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

export class WhatsAppNativeAdapter implements ChannelAdapter {
  public readonly name = 'whatsapp-native';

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
        env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

      if (mode === 'subscribe' && expectedToken && token === expectedToken && challenge) {
        return { valid: true, challengeResponse: challenge };
      }

      return { valid: false, reason: 'WhatsApp webhook verification challenge failed' };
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

  private async resolveMediaUrl(
    mediaId: string,
    accessToken: string,
  ): Promise<{ url?: string; mimeType?: string }> {
    if (!accessToken) {
      return {};
    }

    const metaRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!metaRes.ok) {
      return {};
    }

    const metaJson = (await metaRes.json()) as { url?: string; mime_type?: string };
    return { url: metaJson.url, mimeType: metaJson.mime_type };
  }

  public async parseInbound(
    payload: unknown,
    context: AdapterContext,
  ): Promise<UnifiedInboundMessage[]> {
    const body = payload as WhatsAppWebhookPayload;
    const accessToken =
      typeof context.config.accessToken === 'string' ? context.config.accessToken : '';

    const results: UnifiedInboundMessage[] = [];

    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value?.messages?.length) {
          continue;
        }

        const phoneNumberId = value.metadata?.phone_number_id;
        const contactMap = new Map<string, string>();
        for (const c of value.contacts ?? []) {
          if (c.profile?.name) {
            contactMap.set(c.wa_id, c.profile.name);
          }
        }

        for (const msg of value.messages) {
          let contentType: NormalizedContentType = 'TEXT';
          let text = msg.text?.body ?? '';
          let mediaDescriptor: WhatsAppMediaDescriptor | undefined;

          if (msg.type === 'image' && msg.image) {
            contentType = 'IMAGE';
            mediaDescriptor = msg.image;
            text = msg.image.caption ?? '[Image]';
          } else if ((msg.type === 'audio' || msg.type === 'voice') && (msg.audio || msg.voice)) {
            contentType = 'AUDIO';
            mediaDescriptor = msg.audio ?? msg.voice;
            text = '[Voice Note]';
          } else if (msg.type === 'video' && msg.video) {
            contentType = 'VIDEO';
            mediaDescriptor = msg.video;
            text = msg.video.caption ?? '[Video]';
          } else if (msg.type === 'document' && msg.document) {
            contentType = 'DOCUMENT';
            mediaDescriptor = msg.document;
            text = msg.document.caption ?? msg.document.filename ?? '[Document]';
          }

          let mediaRemoteUrl: string | undefined;
          let mediaMimeType: string | undefined = mediaDescriptor?.mime_type;

          if (mediaDescriptor?.id && accessToken) {
            const resolved = await this.resolveMediaUrl(mediaDescriptor.id, accessToken);
            mediaRemoteUrl = resolved.url;
            mediaMimeType = mediaMimeType ?? resolved.mimeType;
          }

          results.push({
            externalMessageId: msg.id,
            channelType: 'WHATSAPP',
            externalAccountId: phoneNumberId,
            contactExternalId: msg.from,
            contactName: contactMap.get(msg.from),
            contactPhone: msg.from,
            contentType,
            text,
            mediaRemoteUrl,
            mediaMimeType,
            mediaAuthHeaders: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
            mediaFilename: mediaDescriptor?.filename,
            timestamp: msg.timestamp ? new Date(Number(msg.timestamp) * 1000) : new Date(),
            rawPayload: msg as unknown as Record<string, unknown>,
          });
        }
      }
    }

    return results;
  }

  public async sendMessage(
    message: UnifiedOutboundMessage,
    context: AdapterContext,
  ): Promise<OutboundSendResult> {
    const accessToken =
      typeof context.config.accessToken === 'string' ? context.config.accessToken : '';
    const phoneNumberId =
      (typeof context.config.phoneNumberId === 'string' && context.config.phoneNumberId) ||
      context.externalAccountId;

    if (!accessToken || !phoneNumberId) {
      throw new OutboundProviderError('PERMANENT', 'META_CHANNEL_CONFIGURATION_MISSING');
    }
    if (!message.recipientExternalId.trim()) {
      throw new OutboundProviderError('PERMANENT', 'META_RECIPIENT_MISSING');
    }

    const payloadBody: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: message.recipientExternalId,
    };

    if (message.contentType === 'TEXT' || !message.mediaUrl) {
      payloadBody.type = 'text';
      payloadBody.text = { body: message.text };
    } else if (message.contentType === 'IMAGE') {
      payloadBody.type = 'image';
      payloadBody.image = { link: message.mediaUrl, caption: message.text || undefined };
    } else if (message.contentType === 'AUDIO') {
      payloadBody.type = 'audio';
      payloadBody.audio = { link: message.mediaUrl };
    } else if (message.contentType === 'VIDEO') {
      payloadBody.type = 'video';
      payloadBody.video = { link: message.mediaUrl, caption: message.text || undefined };
    } else {
      payloadBody.type = 'document';
      payloadBody.document = {
        link: message.mediaUrl,
        caption: message.text || undefined,
        filename: message.mediaFilename ?? 'document',
      };
    }

    const response = await fetch(
      `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payloadBody),
      },
    );

    const data = await readMetaSendResponse(response);
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const externalMessageId = asProviderMessageId(readResponseObject(messages[0])?.id);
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
        message: `Action "${action.actionName}" is not implemented on WhatsApp native adapter`,
      },
    };
  }
}
