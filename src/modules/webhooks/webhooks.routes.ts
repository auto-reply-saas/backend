import type { FastifyInstance, FastifyRequest } from 'fastify';
import { adapterRegistry } from '../../adapters/registry';
import type { NormalizedChannelType, NormalizedProviderType } from '../../adapters/types';
import { prisma } from '../../config/db';
import { env } from '../../config/env';
import { BadRequestError, UnauthorizedError } from '../../utils/errors';
import { createLogger } from '../../utils/logger';
import { inboundQueue } from '../../workers/queues';
import { channelsService } from '../channels/channels.service';

const log = createLogger({ module: 'webhooks' });

function extractRawBody(request: FastifyRequest): string {
  if (request.rawBody) {
    return request.rawBody.toString('utf8');
  }
  return typeof request.body === 'string'
    ? request.body
    : JSON.stringify(request.body ?? {});
}

function extractMetaAccountId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const obj = payload as {
    entry?: Array<{
      id?: string;
      changes?: Array<{ value?: { metadata?: { phone_number_id?: string } } }>;
    }>;
  };
  return obj.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id ?? obj.entry?.[0]?.id;
}

function extractComposioAccountId(payload: unknown): {
  accountId?: string;
  conflictingIds?: string[];
} {
  if (!payload || typeof payload !== 'object') return {};
  const obj = payload as {
    data?: {
      connectionId?: unknown;
      connectedAccountId?: unknown;
      connection_id?: unknown;
      connected_account_id?: unknown;
    };
    payload?: {
      connectionId?: unknown;
      connectedAccountId?: unknown;
      connection_id?: unknown;
      connected_account_id?: unknown;
    };
    metadata?: {
      connected_account_id?: unknown;
      connection_id?: unknown;
      connectedAccountId?: unknown;
      connectionId?: unknown;
    };
    connection_id?: unknown;
    connected_account_id?: unknown;
  };

  const candidates = [
    obj.data?.connectedAccountId,
    obj.data?.connectionId,
    obj.data?.connected_account_id,
    obj.data?.connection_id,
    obj.payload?.connectedAccountId,
    obj.payload?.connectionId,
    obj.payload?.connected_account_id,
    obj.payload?.connection_id,
    obj.metadata?.connected_account_id,
    obj.metadata?.connection_id,
    obj.metadata?.connectedAccountId,
    obj.metadata?.connectionId,
    obj.connected_account_id,
    obj.connection_id,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());

  const unique = Array.from(new Set(candidates));
  if (unique.length > 1) {
    return { conflictingIds: unique };
  }
  return { accountId: unique[0] };
}

export async function webhookRoutes(fastify: FastifyInstance): Promise<void> {
  // Capture rawBody on webhook routes for HMAC-SHA256 signature verification
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request, body, done) => {
      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      request.rawBody = rawBuffer;
      try {
        const json = rawBuffer.length > 0 ? JSON.parse(rawBuffer.toString('utf8')) : {};
        done(null, json);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // WhatsApp Native Webhook Verification (GET) & Instant-Ack Ingestion (POST)
  fastify.get('/whatsapp', async (request, reply) => {
    const adapter = adapterRegistry.getAdapter('WHATSAPP', 'NATIVE');
    const result = await adapter.verifyWebhook({
      method: 'GET',
      headers: request.headers,
      query: request.query as Record<string, string | string[] | undefined>,
      rawBody: '',
    });

    if (!result.valid) {
      throw new UnauthorizedError(result.reason ?? 'Webhook verification failed');
    }
    return reply.type('text/plain').send(result.challengeResponse ?? 'OK');
  });

  fastify.post('/whatsapp', async (request, reply) => {
    const adapter = adapterRegistry.getAdapter('WHATSAPP', 'NATIVE');
    const verify = await adapter.verifyWebhook({
      method: 'POST',
      headers: request.headers,
      query: request.query as Record<string, string | string[] | undefined>,
      rawBody: extractRawBody(request),
    });

    if (!verify.valid) {
      throw new UnauthorizedError(verify.reason ?? 'Invalid webhook signature');
    }

    await inboundQueue.add('whatsapp-native-inbound', {
      channelType: 'WHATSAPP',
      provider: 'NATIVE',
      authenticatedWhatsAppStatus: Boolean(env.META_APP_SECRET),
      externalAccountId: extractMetaAccountId(request.body),
      rawPayload: request.body,
      receivedAt: new Date().toISOString(),
    });

    return reply.code(200).send({ received: true });
  });

  // Instagram Native Webhook Verification (GET) & Instant-Ack Ingestion (POST)
  fastify.get('/instagram', async (request, reply) => {
    const adapter = adapterRegistry.getAdapter('INSTAGRAM', 'NATIVE');
    const result = await adapter.verifyWebhook({
      method: 'GET',
      headers: request.headers,
      query: request.query as Record<string, string | string[] | undefined>,
      rawBody: '',
    });

    if (!result.valid) {
      throw new UnauthorizedError(result.reason ?? 'Webhook verification failed');
    }
    return reply.type('text/plain').send(result.challengeResponse ?? 'OK');
  });

  fastify.post('/instagram', async (request, reply) => {
    const adapter = adapterRegistry.getAdapter('INSTAGRAM', 'NATIVE');
    const verify = await adapter.verifyWebhook({
      method: 'POST',
      headers: request.headers,
      query: request.query as Record<string, string | string[] | undefined>,
      rawBody: extractRawBody(request),
    });

    if (!verify.valid) {
      throw new UnauthorizedError(verify.reason ?? 'Invalid webhook signature');
    }

    await inboundQueue.add('instagram-native-inbound', {
      channelType: 'INSTAGRAM',
      provider: 'NATIVE',
      externalAccountId: extractMetaAccountId(request.body),
      rawPayload: request.body,
      receivedAt: new Date().toISOString(),
    });

    return reply.code(200).send({ received: true });
  });

  // Composio Universal Bridge Webhook (Instant-Ack)
  fastify.post<{
    Params: { channelType?: string };
  }>('/composio/:channelType?', async (request, reply) => {
    const rawChannel = request.params.channelType?.trim().toUpperCase();
    const explicitChannelType: NormalizedChannelType | undefined =
      rawChannel === 'WHATSAPP' ||
      rawChannel === 'INSTAGRAM' ||
      rawChannel === 'EMAIL' ||
      rawChannel === 'WEB_WIDGET' ||
      rawChannel === 'CUSTOM'
        ? rawChannel
        : undefined;

    if (rawChannel && !explicitChannelType) {
      throw new BadRequestError(`Unsupported Composio webhook channel type: ${rawChannel}`);
    }

    const adapter = adapterRegistry.getAdapter(explicitChannelType ?? 'CUSTOM', 'COMPOSIO');
    const verify = await adapter.verifyWebhook({
      method: 'POST',
      headers: request.headers,
      query: request.query as Record<string, string | string[] | undefined>,
      rawBody: extractRawBody(request),
    });

    if (!verify.valid) {
      throw new UnauthorizedError(verify.reason ?? 'Invalid Composio webhook signature');
    }

    const { accountId, conflictingIds } = extractComposioAccountId(request.body);
    if (conflictingIds && conflictingIds.length > 1) {
      log.warn(
        {
          channelType: explicitChannelType ?? 'AUTO',
          conflictingAccountCount: conflictingIds.length,
        },
        'Rejected Composio webhook with conflicting connected account identifiers',
      );
      throw new BadRequestError(
        'Conflicting connected account identifiers in Composio webhook payload',
      );
    }

    if (!accountId) {
      log.warn(
        { channelType: explicitChannelType ?? 'AUTO' },
        'Composio webhook missing connected account identifier; ignoring without routing',
      );
      return reply.code(200).send({ received: true, routed: false });
    }

    await inboundQueue.add('composio-inbound', {
      ...(explicitChannelType ? { channelType: explicitChannelType } : {}),
      provider: 'COMPOSIO',
      externalAccountId: accountId,
      rawPayload: request.body,
      receivedAt: new Date().toISOString(),
    });

    log.debug(
      { channelType: explicitChannelType ?? 'AUTO', externalAccountId: accountId },
      'Composio webhook queued for account-based routing',
    );
    return reply.code(200).send({ received: true, routed: true });
  });

  // Live Chat Web Widget Inbound Message Endpoint (Instant-Ack)
  fastify.post<{ Params: { widgetPublicKey: string } }>(
    '/widget/:widgetPublicKey',
    async (request, reply) => {
      const channel = await prisma.channel.findFirst({
        where: {
          widgetPublicKey: request.params.widgetPublicKey,
          type: 'WEB_WIDGET',
          isActive: true,
        },
      });

      if (!channel) {
        throw new UnauthorizedError('Invalid or inactive widget key');
      }

      const adapter = adapterRegistry.getAdapter('WEB_WIDGET', 'NATIVE');
      const verify = await adapter.verifyWebhook(
        {
          method: 'POST',
          headers: {
            ...request.headers,
            'x-widget-key': request.params.widgetPublicKey,
          },
          query: request.query as Record<string, string | string[] | undefined>,
          rawBody: extractRawBody(request),
        },
        channelsService.toAdapterContext(channel),
      );

      if (!verify.valid) {
        throw new UnauthorizedError(verify.reason ?? 'Widget verification failed');
      }

      const provider: NormalizedProviderType = channel.provider;
      await inboundQueue.add('webwidget-inbound', {
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        channelType: 'WEB_WIDGET',
        provider,
        rawPayload: request.body,
        receivedAt: new Date().toISOString(),
      });

      return reply.code(200).send({ received: true });
    },
  );
}
