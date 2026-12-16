import crypto from 'node:crypto';
import type { Composio as ComposioClientType } from '@composio/core';
import type { Channel, ChannelType } from '@prisma/client';
import type { AiToolDefinition } from '../ai/providers/groq.provider';
import { prisma } from '../config/db';
import { env } from '../config/env';
import { redis } from '../config/redis';
import { boundedOperation, withComposioTriggerLease } from '../utils/composio-trigger-lease';
import { verifyHmacSha256 } from '../utils/crypto';
import { BadRequestError, ExternalServiceError, ForbiddenError } from '../utils/errors';
import { composioReceiptId, readResponseObject } from './outbound-provider-evidence';
import { createLogger } from '../utils/logger';
import {
  OutboundProviderError,
  type AdapterActionInput,
  type AdapterActionResult,
  type AdapterContext,
  type ChannelAdapter,
  type NormalizedChannelType,
  type NormalizedContentType,
  type OutboundSendResult,
  type UnifiedInboundMessage,
  type UnifiedOutboundMessage,
  type WebhookVerifyInput,
  type WebhookVerifyResult,
} from './types';

const log = createLogger({ module: 'composio-adapter' });

let composioPromise: Promise<ComposioClientType> | null = null;

async function getComposioClient(): Promise<ComposioClientType> {
  if (!env.COMPOSIO_API_KEY) {
    throw new ExternalServiceError('Composio', 'COMPOSIO_API_KEY is not configured');
  }

  if (!composioPromise) {
    composioPromise = import('@composio/core').then(({ Composio }) => {
      return new Composio({ apiKey: env.COMPOSIO_API_KEY });
    });
  }

  return composioPromise;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  key: string,
): string {
  const val = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? '';
  return val ?? '';
}

interface ComposioTriggerEnvelope {
  type?: string;
  triggerSlug?: string;
  data?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  metadata?: {
    trigger_slug?: string;
    connected_account_id?: string;
    connection_id?: string;
  };
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function resolveDefaultSendAction(
  channelType: NormalizedChannelType,
  context: AdapterContext,
): string {
  if (typeof context.config.sendActionSlug === 'string' && context.config.sendActionSlug) {
    return context.config.sendActionSlug;
  }

  switch (channelType) {
    case 'WHATSAPP':
      return 'WHATSAPP_SEND_MESSAGE';
    case 'INSTAGRAM':
      return 'INSTAGRAM_SEND_TEXT_MESSAGE';
    case 'EMAIL':
      return 'GMAIL_SEND_EMAIL';
    default:
      return 'COMPOSIO_SEND_MESSAGE';
  }
}

const MAX_AGENT_TOOLS = 20;

function resolveChannelToolkitSlug(channel: Pick<Channel, 'type' | 'metadata'>): string | null {
  const meta =
    channel.metadata && typeof channel.metadata === 'object'
      ? (channel.metadata as Record<string, unknown>)
      : {};
  if (typeof meta.toolkit === 'string' && meta.toolkit.trim().length > 0) {
    return meta.toolkit.trim().toLowerCase();
  }
  switch (channel.type) {
    case 'WHATSAPP':
      return 'whatsapp';
    case 'INSTAGRAM':
      return 'instagram';
    case 'EMAIL':
      return 'gmail';
    default:
      return null;
  }
}

function resolveChannelConnectionId(
  channel: Pick<Channel, 'externalAccountId' | 'metadata'>,
): string | undefined {
  const meta =
    channel.metadata && typeof channel.metadata === 'object'
      ? (channel.metadata as Record<string, unknown>)
      : {};
  if (typeof meta.composioConnectionId === 'string' && meta.composioConnectionId.trim()) {
    return meta.composioConnectionId.trim();
  }
  return channel.externalAccountId ?? undefined;
}

function inferToolkitPrefixFromToolName(toolName: string): string {
  const upper = toolName.trim().toUpperCase();
  const idx = upper.indexOf('_');
  if (idx <= 0) return upper.toLowerCase();
  return upper.slice(0, idx).toLowerCase();
}

function isToolkitCompatibleWithChannelType(
  toolkit: string,
  channelType: ChannelType | NormalizedChannelType,
): boolean {
  const slug = toolkit.trim().toLowerCase();
  switch (channelType) {
    case 'WEB_WIDGET':
      return false;
    case 'WHATSAPP':
      return slug === 'whatsapp';
    case 'INSTAGRAM':
      return slug === 'instagram';
    case 'EMAIL':
      return slug === 'gmail' || slug === 'outlook' || slug.includes('mail');
    case 'CUSTOM':
      return slug.length > 0;
    default:
      return false;
  }
}

function resolveSupportedInboundTriggerSlug(toolkit: string): string | null {
  switch (toolkit.trim().toLowerCase()) {
    case 'whatsapp':
      return 'WHATSAPP_NEW_MESSAGE';
    case 'instagram':
      return 'INSTAGRAM_NEW_MESSAGE';
    case 'gmail':
      return 'GMAIL_NEW_GMAIL_MESSAGE';
    default:
      return null;
  }
}

function extractComposioOwnerId(account: unknown): string | undefined {
  if (!account || typeof account !== 'object') return undefined;
  const record = account as { userId?: unknown; entityId?: unknown };
  if (typeof record.userId === 'string' && record.userId.trim()) {
    return record.userId.trim();
  }
  if (typeof record.entityId === 'string' && record.entityId.trim()) {
    return record.entityId.trim();
  }
  return undefined;
}

export interface ValidatedComposioConnection {
  connectedAccountId: string;
  toolkit: string;
  authConfigId: string | null;
  status: string;
  composioEntityId: string;
}

export class ComposioAdapter implements ChannelAdapter {
  public readonly name = 'composio-bridge';

  public async validateWorkspaceConnection(params: {
    workspaceId: string;
    connectionId?: string;
    toolkit?: string;
    expectedChannelType?: ChannelType | NormalizedChannelType;
    outboundPreflight?: boolean;
    allowInactive?: boolean;
  }): Promise<ValidatedComposioConnection> {
    const composio = await getComposioClient();
    const composioUserId = params.workspaceId;
    const requestedToolkit = params.toolkit?.trim().toLowerCase();
    const requestedConnectionId = params.connectionId?.trim();

    if (params.expectedChannelType === 'WEB_WIDGET') {
      throw new BadRequestError('WEB_WIDGET channels cannot use the Composio provider');
    }

    interface ComposioAccountRecord {
      id: string;
      status: string;
      toolkit?: { slug?: string } | null;
      authConfig?: { id?: string } | null;
      userId?: string;
      entityId?: string;
    }

    let matched: ComposioAccountRecord | null = null;

    if (requestedConnectionId) {
      const fetched = await (params.outboundPreflight
        ? composio.connectedAccounts.get(requestedConnectionId, { signal: AbortSignal.timeout(8_000) })
        : composio.connectedAccounts.get(requestedConnectionId))
        .catch((error: unknown) => {
          if (params.outboundPreflight) {
            const record = readResponseObject(error);
            const status = record?.status ?? readResponseObject(record?.response)?.status;
            if (![400, 401, 403, 404].includes(Number(status))) {
              throw new OutboundProviderError('TRANSIENT', 'COMPOSIO_ACCOUNT_CHECK_UNAVAILABLE');
            }
          }
          return null;
        });

      if (!fetched) {
        throw new BadRequestError(
          'Composio connection was not found or could not be verified',
        );
      }

      const ownerId = extractComposioOwnerId(fetched);
      if (!ownerId) {
        throw new ForbiddenError(
          'Composio connection ownership could not be verified',
        );
      }
      if (ownerId !== composioUserId) {
        throw new ForbiddenError(
          'Unauthorized: Composio connection belongs to another workspace',
        );
      }

      matched = fetched as unknown as ComposioAccountRecord;
    } else {
      const listRes = await composio.connectedAccounts.list({
        userIds: [composioUserId],
        ...(requestedToolkit ? { toolkitSlugs: [requestedToolkit] } : {}),
        statuses: ['ACTIVE'],
        orderBy: 'updated_at',
        limit: 20,
      });

      const candidate = listRes.items[0] ?? null;
      if (candidate) {
        const ownerId = extractComposioOwnerId(candidate);
        if (ownerId && ownerId !== composioUserId) {
          throw new ForbiddenError(
            'Unauthorized: Composio connection belongs to another workspace',
          );
        }
        matched = candidate as unknown as ComposioAccountRecord;
      }
    }

    if (!matched) {
      throw new BadRequestError(
        requestedToolkit
          ? `No ACTIVE Composio connection found for "${requestedToolkit}". Please complete authorization and try again.`
          : 'No ACTIVE Composio connection found for this workspace.',
      );
    }

    if (matched.status !== 'ACTIVE' && !params.allowInactive) {
      throw new BadRequestError(
        `Composio connection is not ACTIVE (current status: ${matched.status})`,
      );
    }

    const actualToolkit = matched.toolkit?.slug?.trim().toLowerCase();
    if (!actualToolkit) {
      throw new BadRequestError('Composio connection toolkit could not be verified');
    }

    if (requestedToolkit && actualToolkit !== requestedToolkit) {
      throw new BadRequestError(
        `Composio connection toolkit mismatch: expected "${requestedToolkit}", got "${actualToolkit}"`,
      );
    }

    if (
      params.expectedChannelType &&
      !isToolkitCompatibleWithChannelType(actualToolkit, params.expectedChannelType)
    ) {
      throw new BadRequestError(
        `Channel type "${params.expectedChannelType}" is incompatible with Composio toolkit "${actualToolkit}"`,
      );
    }

    return {
      connectedAccountId: matched.id,
      toolkit: actualToolkit,
      authConfigId: matched.authConfig?.id ?? null,
      status: matched.status,
      composioEntityId: composioUserId,
    };
  }

  public async getWorkspaceAgentTools(workspaceId: string): Promise<AiToolDefinition[]> {
    if (!env.COMPOSIO_API_KEY) {
      return [];
    }

    const channels = await prisma.channel.findMany({
      where: {
        workspaceId,
        provider: 'COMPOSIO',
        isActive: true,
      },
      select: {
        id: true,
        type: true,
        metadata: true,
      },
    });

    const toolkits = Array.from(
      new Set(
        channels
          .map((ch) => resolveChannelToolkitSlug(ch))
          .filter((slug): slug is string => Boolean(slug)),
      ),
    );

    if (toolkits.length === 0) {
      return [];
    }

    try {
      const composio = await getComposioClient();
      const rawTools = await composio.tools.getRawComposioTools({
        toolkits,
        limit: MAX_AGENT_TOOLS,
      });

      return rawTools.slice(0, MAX_AGENT_TOOLS).map((tool) => ({
        name: tool.slug,
        description: tool.description || tool.name || tool.slug,
        parameters:
          tool.inputParameters && typeof tool.inputParameters === 'object'
            ? (tool.inputParameters as Record<string, unknown>)
            : { type: 'object', properties: {} },
      }));
    } catch (err) {
      log.warn(
        {
          workspaceId,
          toolkits,
          err: err instanceof Error ? err.message : err,
        },
        'Failed to fetch dynamic Composio tools for workspace; continuing with built-in tools',
      );
      return [];
    }
  }

  public async executeWorkspaceTool(params: {
    workspaceId: string;
    toolName: string;
    args: Record<string, unknown>;
    connectionId?: string;
  }): Promise<{ success: boolean; output: unknown; error?: string }> {
    const channels = await prisma.channel.findMany({
      where: {
        workspaceId: params.workspaceId,
        provider: 'COMPOSIO',
        isActive: true,
      },
      select: {
        id: true,
        type: true,
        externalAccountId: true,
        metadata: true,
      },
    });

    if (channels.length === 0) {
      return {
        success: false,
        output: null,
        error: 'No active Composio integrations connected for this workspace',
      };
    }

    const toolkitToConnection = new Map<string, string>();
    const connectionToToolkit = new Map<string, string>();

    for (const ch of channels) {
      const meta =
        ch.metadata && typeof ch.metadata === 'object'
          ? (ch.metadata as Record<string, unknown>)
          : {};
      if (
        typeof meta.composioEntityId === 'string' &&
        meta.composioEntityId.trim() &&
        meta.composioEntityId.trim() !== params.workspaceId
      ) {
        continue;
      }

      const slug = resolveChannelToolkitSlug(ch);
      const connId = resolveChannelConnectionId(ch);
      if (slug && connId) {
        toolkitToConnection.set(slug, connId);
        connectionToToolkit.set(connId, slug);
      }
    }

    const inferredToolkit = inferToolkitPrefixFromToolName(params.toolName);

    if (params.connectionId) {
      const ownedToolkit = connectionToToolkit.get(params.connectionId);
      if (!ownedToolkit) {
        return {
          success: false,
          output: null,
          error: 'Unauthorized: connectionId does not belong to this workspace',
        };
      }
      if (ownedToolkit !== inferredToolkit) {
        return {
          success: false,
          output: null,
          error: `Unauthorized: connectionId toolkit "${ownedToolkit}" does not match tool "${params.toolName}"`,
        };
      }
    }

    const connectedAccountId =
      params.connectionId ?? toolkitToConnection.get(inferredToolkit);

    if (!connectedAccountId) {
      return {
        success: false,
        output: null,
        error: `Unauthorized: workspace does not own an active "${inferredToolkit}" integration for tool "${params.toolName}"`,
      };
    }

    try {
      await this.validateWorkspaceConnection({
        workspaceId: params.workspaceId,
        connectionId: connectedAccountId,
        toolkit: inferredToolkit,
      });

      const composio = await getComposioClient();
      const result = await composio.tools.execute(params.toolName, {
        userId: params.workspaceId,
        connectedAccountId,
        arguments: params.args,
        dangerouslySkipVersionCheck: true,
      });

      if (!result.successful) {
        return {
          success: false,
          output: result.data ?? null,
          error: result.error ?? `Tool "${params.toolName}" execution failed`,
        };
      }

      return {
        success: true,
        output: result.data ?? { ok: true },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Composio tool execution error';
      log.warn(
        { workspaceId: params.workspaceId, toolName: params.toolName, err: message },
        'Composio workspace tool execution failed',
      );
      return {
        success: false,
        output: null,
        error: message,
      };
    }
  }

  public async verifyWebhook(
    input: WebhookVerifyInput,
    context?: AdapterContext,
  ): Promise<WebhookVerifyResult> {
    if (input.method === 'GET') {
      return { valid: true };
    }

    const secret =
      (typeof context?.config.webhookSecret === 'string' && context.config.webhookSecret) ||
      env.COMPOSIO_WEBHOOK_SECRET;

    if (!secret) {
      log.warn('Composio webhook secret is not configured; rejecting webhook');
      return {
        valid: false,
        reason: 'Composio webhook secret is not configured',
      };
    }

    const signature = getHeader(input.headers, 'webhook-signature');
    const id = getHeader(input.headers, 'webhook-id');
    const timestamp = getHeader(input.headers, 'webhook-timestamp');

    if (signature && id && timestamp && env.COMPOSIO_API_KEY) {
      try {
        const composio = await getComposioClient();
        const rawPayload = Buffer.isBuffer(input.rawBody)
          ? input.rawBody.toString('utf8')
          : input.rawBody;

        await composio.triggers.verifyWebhook({
          payload: rawPayload,
          signature,
          id,
          timestamp,
          secret,
        });
        return { valid: true };
      } catch (err) {
        log.warn({ err }, 'Composio SDK trigger signature verification failed');
        return { valid: false, reason: 'Invalid Composio webhook signature' };
      }
    }

    const fallbackSig =
      getHeader(input.headers, 'x-composio-signature') ||
      getHeader(input.headers, 'x-webhook-signature');

    const valid = verifyHmacSha256(input.rawBody, fallbackSig, secret);
    return valid
      ? { valid: true }
      : { valid: false, reason: 'Invalid Composio HMAC webhook signature' };
  }

  public async parseInbound(
    payload: unknown,
    context: AdapterContext,
  ): Promise<UnifiedInboundMessage[]> {
    if (!payload || typeof payload !== 'object') {
      return [];
    }

    const envelope = payload as ComposioTriggerEnvelope;
    const data = envelope.data ?? envelope.payload ?? (payload as Record<string, unknown>);

    const contactExternalId =
      pickString(data, [
        'from',
        'senderId',
        'sender_id',
        'senderEmail',
        'sender_email',
        'phone',
        'wa_id',
        'user_id',
        'threadId',
      ]) ?? 'unknown';

    const text =
      pickString(data, ['text', 'body', 'message', 'snippet', 'subject', 'caption']) ?? '';

    const mediaRemoteUrl = pickString(data, [
      'mediaUrl',
      'media_url',
      'attachmentUrl',
      'attachment_url',
      'fileUrl',
    ]);

    if (!text && !mediaRemoteUrl) {
      return [];
    }

    const rawContentType = (
      pickString(data, ['contentType', 'content_type', 'mediaType', 'type']) ?? 'TEXT'
    ).toUpperCase();

    const contentType: NormalizedContentType =
      rawContentType === 'IMAGE' ||
      rawContentType === 'AUDIO' ||
      rawContentType === 'VIDEO' ||
      rawContentType === 'DOCUMENT'
        ? rawContentType
        : mediaRemoteUrl
          ? 'DOCUMENT'
          : 'TEXT';

    const externalMessageId =
      pickString(data, ['messageId', 'message_id', 'id', 'mid']) ??
      `comp_${crypto.randomUUID()}`;

    const externalAccountId =
      envelope.metadata?.connected_account_id ??
      envelope.metadata?.connection_id ??
      pickString(data, ['connectedAccountId', 'connectionId']) ??
      context.externalAccountId ??
      undefined;

    return [
      {
        externalMessageId,
        channelType: context.channelType,
        externalAccountId,
        contactExternalId,
        contactName: pickString(data, ['senderName', 'sender_name', 'name', 'fromName']),
        contactEmail: pickString(data, ['senderEmail', 'sender_email', 'email']),
        contactPhone: pickString(data, ['phone', 'fromPhone', 'wa_id']),
        contentType,
        text: text || `[${contentType.toLowerCase()}]`,
        mediaRemoteUrl,
        mediaMimeType: pickString(data, ['mimeType', 'mime_type']),
        mediaFilename: pickString(data, ['filename', 'file_name']),
        timestamp: new Date(),
        rawPayload: payload as Record<string, unknown>,
      },
    ];
  }

  public async sendMessage(
    message: UnifiedOutboundMessage,
    context: AdapterContext,
  ): Promise<OutboundSendResult> {
    if (!env.COMPOSIO_API_KEY) {
      throw new OutboundProviderError('PERMANENT', 'COMPOSIO_CHANNEL_CONFIGURATION_MISSING');
    }
    let composio: ComposioClientType;
    try {
      composio = await getComposioClient();
    } catch {
      throw new OutboundProviderError('TRANSIENT', 'COMPOSIO_CLIENT_UNAVAILABLE');
    }
    const actionSlug = resolveDefaultSendAction(context.channelType, context);
    if (
      typeof context.config.composioUserId === 'string' &&
      context.config.composioUserId.trim() &&
      context.config.composioUserId.trim() !== context.workspaceId
    ) {
      throw new OutboundProviderError('PERMANENT', 'COMPOSIO_ACCOUNT_UNAUTHORIZED');
    }

    const configuredAccountId = typeof context.config.connectedAccountId === 'string'
      ? context.config.connectedAccountId.trim() : '';
    if (context.externalAccountId && configuredAccountId && configuredAccountId !== context.externalAccountId) {
      throw new OutboundProviderError('PERMANENT', 'COMPOSIO_ACCOUNT_MAPPING_CONFLICT');
    }
    const connectedAccountId = context.externalAccountId || configuredAccountId;
    if (!connectedAccountId) {
      throw new OutboundProviderError('PERMANENT', 'COMPOSIO_CHANNEL_CONFIGURATION_MISSING');
    }
    if (!message.recipientExternalId.trim()) {
      throw new OutboundProviderError('PERMANENT', 'COMPOSIO_RECIPIENT_MISSING');
    }

    try {
      const verified = await this.validateWorkspaceConnection({
        workspaceId: context.workspaceId,
        connectionId: connectedAccountId,
        expectedChannelType: context.channelType,
        outboundPreflight: true,
      });
      if (verified.connectedAccountId !== connectedAccountId) {
        throw new OutboundProviderError('PERMANENT', 'COMPOSIO_ACCOUNT_MAPPING_CONFLICT');
      }
    } catch (err) {
      if (err instanceof OutboundProviderError) throw err;
      if (err instanceof BadRequestError || err instanceof ForbiddenError) {
        throw new OutboundProviderError('PERMANENT', 'COMPOSIO_ACCOUNT_UNAUTHORIZED', err.message);
      }
      throw new OutboundProviderError('TRANSIENT', 'COMPOSIO_ACCOUNT_CHECK_UNAVAILABLE');
    }

    const actionArguments: Record<string, unknown> =
      context.channelType === 'EMAIL'
        ? {
            recipient_email: message.recipientExternalId,
            to: message.recipientExternalId,
            subject:
              (typeof message.metadata?.subject === 'string' && message.metadata.subject) ||
              'Support Reply',
            body: message.text,
          }
        : {
            to: message.recipientExternalId,
            recipient_id: message.recipientExternalId,
            text: message.text,
            body: message.text,
            ...(message.mediaUrl ? { media_url: message.mediaUrl } : {}),
          };

    const result = await composio.tools.execute(actionSlug, {
      userId: context.workspaceId,
      connectedAccountId,
      arguments: actionArguments,
      dangerouslySkipVersionCheck: true,
    }, { signal: AbortSignal.timeout(15_000) });

    // A bridge-level error can occur after the upstream accepted the send.
    // Without a structured, authoritative rejection or receipt we cannot retry.
    if (!result.successful) {
      throw new OutboundProviderError('UNCERTAIN', 'COMPOSIO_SUBMISSION_UNCONFIRMED');
    }
    const externalMessageId = composioReceiptId(result.data, context.channelType);
    if (!externalMessageId) {
      throw new OutboundProviderError('UNCERTAIN', 'COMPOSIO_RECEIPT_UNCONFIRMED');
    }
    return { externalMessageId, accepted: true, delivered: false };
  }

  private async listAccountTriggers(
    composio: ComposioClientType, accountId: string, triggerSlug?: string,
  ) {
    type Page = Awaited<ReturnType<ComposioClientType['triggers']['listActive']>>;
    const items: Page['items'] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page: Page = await boundedOperation(composio.triggers.listActive({
        connectedAccountIds: [accountId], showDisabled: true, ...(triggerSlug ? { triggerNames: [triggerSlug] } : {}),
        ...(cursor ? { cursor } : {}),
      }, { signal: AbortSignal.timeout(9_000) }), 10_000, 'Composio trigger listing timed out').catch(() => {
        throw new Error('Composio trigger listing could not be verified; retry later');
      });
      items.push(...(page.items ?? []));
      const next = page.nextCursor;
      cursor = next || undefined;
      if (cursor && (seen.size >= 20 || seen.has(cursor))) throw new Error('Could not list all Composio triggers');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }

  public async ensureInboundTrigger(params: {
    workspaceId: string; connectedAccountId: string; toolkit: string;
    beforeMutation?: () => Promise<void>;
  }): Promise<{
    triggerStatus: 'ACTIVE' | 'FAILED' | 'UNSUPPORTED'; triggerSlug: string | null;
    triggerId: string | null; triggerError: string | null;
  }> {
    const triggerSlug = resolveSupportedInboundTriggerSlug(params.toolkit);
    if (!triggerSlug) return { triggerStatus: 'UNSUPPORTED', triggerSlug, triggerId: null, triggerError: null };
    try {
      return await withComposioTriggerLease(redis, params.connectedAccountId, async (lease) => {
        const composio = await getComposioClient();
        const items = await this.listAccountTriggers(composio, params.connectedAccountId, triggerSlug);
        const existing = items.find((item) => !item.disabledAt) ?? items[0];
        let id = existing?.id;
        if (!existing || existing.disabledAt) {
          await lease.checkpoint();
          await params.beforeMutation?.();
          await lease.checkpoint();
          try {
            if (existing) {
              const result = await boundedOperation(composio.triggers.enable(existing.id, { signal: AbortSignal.any([lease.signal, AbortSignal.timeout(11_000)]) }), 12_000, 'Composio enable timed out');
              if (result.status !== 'success') throw new Error('Composio did not confirm trigger enable');
            } else {
              const result = await boundedOperation(composio.triggers.create(params.workspaceId, triggerSlug, {
                connectedAccountId: params.connectedAccountId,
              }, { signal: AbortSignal.any([lease.signal, AbortSignal.timeout(11_000)]) }), 12_000, 'Composio create timed out');
              id = result?.triggerId;
              if (!id) throw new Error('Composio did not confirm trigger creation');
            }
            await lease.checkpoint();
          } catch {
            lease.markUncertain();
            throw new Error('Composio trigger mutation not confirmed; retry after reconciliation');
          }
        } else {
          await lease.checkpoint();
        }
        if (!id) throw new Error('Composio did not return a trigger ID');
        return { triggerStatus: 'ACTIVE', triggerSlug, triggerId: id, triggerError: null };
      });
    } catch (err) {
      log.warn({ workspaceId: params.workspaceId, toolkit: params.toolkit }, 'Composio inbound trigger not confirmed');
      return {
        triggerStatus: 'FAILED', triggerSlug, triggerId: null,
        triggerError: err instanceof Error ? err.message : 'Failed to register Composio inbound trigger',
      };
    }
  }

  public async disableInboundTriggers(params: { connectedAccountId: string; beforeMutation?: () => Promise<void> }): Promise<{
    status: 'DISABLED' | 'PARTIAL' | 'FAILED'; disabledCount: number; failedCount: number; error: string | null;
  }> {
    let disabledCount = 0;
    let failedCount = 0;
    try {
      if (!env.COMPOSIO_API_KEY) throw new Error('Composio API key is not configured');
      await withComposioTriggerLease(redis, params.connectedAccountId, async (lease) => {
        const composio = await getComposioClient();
        const items = (await this.listAccountTriggers(composio, params.connectedAccountId)).filter((item) => !item.disabledAt);
        for (const item of items) {
          try {
            await lease.checkpoint();
            await params.beforeMutation?.();
            await lease.checkpoint();
            try {
              const result = await boundedOperation(composio.triggers.disable(item.id, { signal: AbortSignal.any([lease.signal, AbortSignal.timeout(11_000)]) }), 12_000, 'Composio disable timed out');
              if (result.status !== 'success') throw new Error('Composio did not confirm trigger disable');
              await lease.checkpoint();
              disabledCount++;
            } catch {
              lease.markUncertain();
              throw new Error('Composio trigger disable not confirmed; retry after reconciliation');
            }
          } catch (err) {
            failedCount = items.length - disabledCount;
            throw err;
          }
        }
        await lease.checkpoint();
      });
      return { status: 'DISABLED', disabledCount, failedCount, error: null };
    } catch (err) {
      log.warn({ connectedAccountId: params.connectedAccountId }, 'Composio external disable incomplete');
      return {
        status: disabledCount > 0 ? 'PARTIAL' : 'FAILED', disabledCount, failedCount,
        error: err instanceof Error ? err.message : 'Composio trigger disabling did not finish',
      };
    }
  }

  public async executeAction(
    action: AdapterActionInput,
    context: AdapterContext,
  ): Promise<AdapterActionResult> {
    const composio = await getComposioClient();
    if (action.entityId && action.entityId !== context.workspaceId) {
      throw new ForbiddenError('Composio entityId does not match workspace');
    }
    if (
      typeof context.config.composioUserId === 'string' &&
      context.config.composioUserId.trim() &&
      context.config.composioUserId.trim() !== context.workspaceId
    ) {
      throw new ForbiddenError('Composio user identity does not match workspace');
    }
    const composioUserId = context.workspaceId;

    if (action.actionName === 'COMPOSIO_CREATE_CONNECT_LINK') {
      const toolkit =
        typeof action.params.toolkit === 'string'
          ? action.params.toolkit.trim().toLowerCase()
          : '';
      const redirectUrl =
        typeof action.params.redirectUrl === 'string' ? action.params.redirectUrl : '';

      if (!toolkit || !redirectUrl) {
        throw new BadRequestError('toolkit and redirectUrl are required for Connect Link');
      }

      try {
        const configs = await composio.authConfigs.list({ toolkit });
        const enabledConfig = configs.items.find(
          (item) => !item.status || item.status === 'ENABLED',
        );

        const connectionRequest = enabledConfig
          ? await composio.connectedAccounts.link(composioUserId, enabledConfig.id, {
              callbackUrl: redirectUrl,
            })
          : await (async () => {
              const session = await composio.create(composioUserId, {
                toolkits: [toolkit],
              });
              return session.authorize(toolkit, { callbackUrl: redirectUrl });
            })();

        if (!connectionRequest.redirectUrl) {
          throw new BadRequestError(
            `Composio did not return a Connect Link URL for "${toolkit}". Please verify its Auth Config in your Composio dashboard (https://app.composio.dev).`,
          );
        }

        return {
          success: true,
          data: {
            redirectUrl: connectionRequest.redirectUrl,
            connectionRequestId: connectionRequest.id,
          },
        };
      } catch (err) {
        if (err instanceof BadRequestError) {
          throw err;
        }
        const rawMessage = err instanceof Error ? err.message : String(err);
        log.warn(
          { toolkit, workspaceId: context.workspaceId, err: rawMessage },
          'Failed to create Composio Hosted Connect Link',
        );
        throw new BadRequestError(
          `Integration "${toolkit}" needs an active Auth Config in your Composio dashboard (https://app.composio.dev -> Auth Configs) before connecting. Details: ${rawMessage}`,
        );
      }
    }

    if (action.actionName === 'COMPOSIO_SYNC_CONNECTION') {
      const toolkit =
        typeof action.params.toolkit === 'string'
          ? action.params.toolkit.trim().toLowerCase()
          : undefined;
      const connectionId =
        typeof action.params.connectionId === 'string' && action.params.connectionId.trim()
          ? action.params.connectionId.trim()
          : undefined;
      const expectedChannelType =
        typeof action.params.expectedChannelType === 'string'
          ? (action.params.expectedChannelType as ChannelType)
          : undefined;

      const validated = await this.validateWorkspaceConnection({
        workspaceId: context.workspaceId,
        connectionId,
        toolkit,
        expectedChannelType,
      });

      const triggerResult = await this.ensureInboundTrigger({
        workspaceId: validated.composioEntityId,
        connectedAccountId: validated.connectedAccountId,
        toolkit: validated.toolkit,
      });

      return {
        success: true,
        data: {
          connectedAccountId: validated.connectedAccountId,
          toolkit: validated.toolkit,
          authConfigId: validated.authConfigId,
          status: validated.status,
          composioEntityId: validated.composioEntityId,
          ...triggerResult,
        },
      };
    }

    const connectedAccountId =
      (typeof context.config.connectedAccountId === 'string' &&
        context.config.connectedAccountId) ||
      context.externalAccountId ||
      undefined;

    if (!connectedAccountId) {
      throw new BadRequestError('Composio channel is missing a connectedAccountId');
    }

    await this.validateWorkspaceConnection({
      workspaceId: context.workspaceId,
      connectionId: connectedAccountId,
      toolkit:
        action.actionName === 'COMPOSIO_SEND_MESSAGE'
          ? undefined
          : inferToolkitPrefixFromToolName(action.actionName),
      expectedChannelType: context.channelType,
    });

    const result = await composio.tools.execute(action.actionName, {
      userId: composioUserId,
      connectedAccountId,
      arguments: action.params,
      dangerouslySkipVersionCheck: true,
    });

    return {
      success: result.successful,
      data: (result.data ?? { error: result.error }) as Record<string, unknown>,
    };
  }
}
