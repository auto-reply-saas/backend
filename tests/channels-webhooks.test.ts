import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adapterRegistry } from '../src/adapters/registry';
import { prisma } from '../src/config/db';
import { env } from '../src/config/env';
import { redis } from '../src/config/redis';
import { decryptJson } from '../src/utils/crypto';
import { processInboundJob } from '../src/workers/inbound.worker';
import { processOutboundJob } from '../src/workers/outbound.worker';
import { inboundQueue } from '../src/workers/queues';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
  testMocks,
} from './setup';

describe('Channels & Webhooks', () => {
  let app: FastifyInstance;
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  let token = '';
  let workspaceId = '';
  let widgetPublicKey = '';

  beforeAll(async () => {
    app = await createTestApp();

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Channel Admin',
        email: `ch-admin-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Channel Org ${suffix}`,
      },
    });
    const body = reg.json<{
      token: string;
      user: { id: string };
      workspace: { id: string };
    }>();
    token = body.token;
    workspaceId = body.workspace.id;
    createdUserIds.push(body.user.id);
    createdWorkspaceIds.push(workspaceId);
  });

  afterAll(async () => {
    await inboundQueue.drain(true);
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('creates WEB_WIDGET, COMPOSIO, and NATIVE channels with AES-256-GCM encryptedConfig at rest', async () => {
    const widgetRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'WEB_WIDGET',
        provider: 'NATIVE',
        name: 'Website Live Chat',
        config: { allowedDomain: 'https://clinic.example.com' },
      },
    });
    expect(widgetRes.statusCode).toBe(201);
    const widgetBody = widgetRes.json<{
      channel: {
        id: string;
        widgetPublicKey: string;
        hasEncryptedConfig: boolean;
        encryptedConfig?: string;
      };
    }>();
    expect(widgetBody.channel.widgetPublicKey).toMatch(/^wk_/);
    expect(widgetBody.channel.hasEncryptedConfig).toBe(true);
    expect(widgetBody.channel.encryptedConfig).toBeUndefined();
    widgetPublicKey = widgetBody.channel.widgetPublicKey;

    const secretToken = `secret_wa_token_${suffix}`;
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceId,
      toolkit: { slug: 'whatsapp' },
      authConfig: { id: 'ac_test_wa' },
    });

    const composioRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'WHATSAPP',
        provider: 'COMPOSIO',
        name: 'WhatsApp via Composio',
        externalAccountId: `conn_${suffix}`,
        config: { accessToken: secretToken, connectedAccountId: `conn_${suffix}` },
      },
    });
    expect(composioRes.statusCode).toBe(201);
    const composioId = composioRes.json<{ channel: { id: string } }>().channel.id;

    const nativeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'INSTAGRAM',
        provider: 'NATIVE',
        name: 'Instagram Native DM',
        externalAccountId: `ig_page_${suffix}`,
        config: { accessToken: `ig_secret_${suffix}` },
      },
    });
    expect(nativeRes.statusCode).toBe(201);

    // Verify encryptedConfig in DB is NOT plaintext and decrypts accurately
    const dbChannel = await prisma.channel.findUnique({ where: { id: composioId } });
    expect(dbChannel?.encryptedConfig).toBeTruthy();
    expect(dbChannel?.encryptedConfig).not.toContain(secretToken);

    const decrypted = decryptJson<Record<string, unknown>>(dbChannel!.encryptedConfig!);
    expect(decrypted.accessToken).toBe(secretToken);
  });

  it('POST /webhooks/composio verifies signature, returns instant 200 OK, and enqueues BullMQ job', async () => {
    const prevSecret = env.COMPOSIO_WEBHOOK_SECRET;
    (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = 'test_composio_secret';

    try {
      const payload = {
        type: 'WHATSAPP_NEW_MESSAGE',
        data: {
          from: '+15551234567',
          text: 'Hello from Composio!',
          connectedAccountId: `conn_${suffix}`,
        },
      };
      const raw = JSON.stringify(payload);
      const validSig = crypto
        .createHmac('sha256', 'test_composio_secret')
        .update(raw)
        .digest('hex');

      const badRes = await app.inject({
        method: 'POST',
        url: '/webhooks/composio/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-composio-signature': '0000000000000000000000000000000000000000000000000000000000000000',
        },
        payload: raw,
      });
      expect(badRes.statusCode).toBe(401);

      const beforeCounts = await inboundQueue.getJobCounts('waiting', 'active', 'delayed');

      const okRes = await app.inject({
        method: 'POST',
        url: '/webhooks/composio/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-composio-signature': validSig,
        },
        payload: raw,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json<{ received: boolean }>().received).toBe(true);

      const afterCounts = await inboundQueue.getJobCounts('waiting', 'active', 'delayed');
      expect(afterCounts.waiting).toBeGreaterThanOrEqual(beforeCounts.waiting + 1);
    } finally {
      (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = prevSecret;
    }
  });

  it('Meta WhatsApp GET verification & POST HMAC signature verification + widget webhook enqueue', async () => {
    const prevVerify = env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
    const prevSecret = env.META_APP_SECRET;
    (env as { WHATSAPP_WEBHOOK_VERIFY_TOKEN: string }).WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'wa_verify_123';
    (env as { META_APP_SECRET: string }).META_APP_SECRET = 'meta_secret_123';

    try {
      const challengeRes = await app.inject({
        method: 'GET',
        url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa_verify_123&hub.challenge=challenge_999',
      });
      expect(challengeRes.statusCode).toBe(200);
      expect(challengeRes.body).toBe('challenge_999');

      const waPayload = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: 'pn_123' },
                  messages: [{ id: 'wamid_1', from: '15550001111', type: 'text', text: { body: 'Hi!' } }],
                },
              },
            ],
          },
        ],
      });

      const badMeta = await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': 'sha256=deadbeef',
        },
        payload: waPayload,
      });
      expect(badMeta.statusCode).toBe(401);

      const validMetaSig =
        'sha256=' +
        crypto.createHmac('sha256', 'meta_secret_123').update(waPayload).digest('hex');

      const okMeta = await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': validMetaSig,
        },
        payload: waPayload,
      });
      expect(okMeta.statusCode).toBe(200);
      expect(okMeta.json<{ received: boolean }>().received).toBe(true);

      // Widget inbound webhook
      const widgetWebhookRes = await app.inject({
        method: 'POST',
        url: `/webhooks/widget/${widgetPublicKey}`,
        payload: {
          visitorId: `visitor_${suffix}`,
          visitorName: 'Emma Clarke',
          text: 'Can I book a check-up for Monday?',
        },
      });
      expect(widgetWebhookRes.statusCode).toBe(200);
      expect(widgetWebhookRes.json<{ received: boolean }>().received).toBe(true);
    } finally {
      (env as { WHATSAPP_WEBHOOK_VERIFY_TOKEN: string }).WHATSAPP_WEBHOOK_VERIFY_TOKEN = prevVerify;
      (env as { META_APP_SECRET: string }).META_APP_SECRET = prevSecret;
    }
  });

  it('rejects Composio webhooks fail-closed when COMPOSIO_WEBHOOK_SECRET is missing', async () => {
    const prevSecret = env.COMPOSIO_WEBHOOK_SECRET;
    (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = '';

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/composio',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ type: 'WHATSAPP_NEW_MESSAGE', data: { text: 'test' } }),
      });
      expect(res.statusCode).toBe(401);
    } finally {
      (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = prevSecret;
    }
  });

  it('does not route inbound messages to another workspace when externalAccountId does not match', async () => {
    const beforeCount = await prisma.message.count({ where: { workspaceId } });

    await processInboundJob({
      data: {
        channelType: 'WHATSAPP',
        provider: 'COMPOSIO',
        externalAccountId: `unknown_external_account_${suffix}`,
        rawPayload: {
          type: 'WHATSAPP_NEW_MESSAGE',
          data: {
            from: '+15559998888',
            text: 'Cross-tenant leak attempt',
          },
        },
        receivedAt: new Date().toISOString(),
      },
    });

    const afterCount = await prisma.message.count({ where: { workspaceId } });
    expect(afterCount).toBe(beforeCount);
  });

  it('prevents duplicate outbound sends via durable DB + Redis idempotency guard', async () => {
    const channel = await prisma.channel.findFirstOrThrow({
      where: { workspaceId, type: 'WHATSAPP', provider: 'COMPOSIO' },
    });
    const contact = await prisma.contact.create({
      data: {
        workspaceId,
        channelType: 'WHATSAPP',
        externalId: `idem_contact_${suffix}`,
        name: 'Idempotency User',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        workspaceId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'HUMAN_REQUIRED',
        aiPaused: true,
      },
    });
    const outboundMsg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId: conversation.id,
        senderType: 'AGENT',
        contentType: 'TEXT',
        body: 'Idempotent reply',
        deliveryStatus: 'PENDING',
      },
    });

    const adapter = adapterRegistry.getAdapter('WHATSAPP', 'COMPOSIO');
    const sendSpy = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({
      delivered: true,
      externalMessageId: `ext_idem_${suffix}`,
    });

    try {
      // Simulate prior attempt succeeded at provider and cached in Redis, while DB stayed PENDING
      await redis.set(
        `outbound:sent:${outboundMsg.id}`,
        JSON.stringify({ delivered: true, externalMessageId: `ext_idem_${suffix}` }),
        'EX',
        60,
      );

      await processOutboundJob({
        data: {
          workspaceId,
          conversationId: conversation.id,
          messageId: outboundMsg.id,
        },
      });

      // Provider sendMessage must NOT be called again
      expect(sendSpy).not.toHaveBeenCalled();

      const synced = await prisma.message.findUniqueOrThrow({
        where: { id: outboundMsg.id },
      });
      expect(synced.deliveryStatus).toBe('SENT');
      expect(synced.externalMessageId).toBe(`ext_idem_${suffix}`);

      // Second retry when DB is already SENT also skips sendMessage
      await processOutboundJob({
        data: {
          workspaceId,
          conversationId: conversation.id,
          messageId: outboundMsg.id,
        },
      });
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      await redis.del(`outbound:sent:${outboundMsg.id}`);
    }
  });

  it('cancels queued AI outbound message when workspace/conversation is in Normal Mode and refuses to re-send DISPATCHING messages', async () => {
    const channel = await prisma.channel.findFirstOrThrow({
      where: { workspaceId, type: 'WHATSAPP', provider: 'COMPOSIO' },
    });
    const contact = await prisma.contact.create({
      data: {
        workspaceId,
        channelType: 'WHATSAPP',
        externalId: `normal_cancel_${suffix}`,
        name: 'Normal Mode User',
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        workspaceId,
        channelId: channel.id,
        contactId: contact.id,
        status: 'HUMAN_REQUIRED',
        aiPaused: true,
        modeOverride: 'FORCE_NORMAL',
      },
    });
    const aiMsg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId: conversation.id,
        senderType: 'AI',
        contentType: 'TEXT',
        body: 'Queued AI reply that should be cancelled',
        deliveryStatus: 'PENDING',
      },
    });
    const dispatchingMsg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId: conversation.id,
        senderType: 'AGENT',
        contentType: 'TEXT',
        body: 'Already in-flight message',
        deliveryStatus: 'DISPATCHING',
      },
    });

    const adapter = adapterRegistry.getAdapter('WHATSAPP', 'COMPOSIO');
    const sendSpy = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({
      delivered: true,
      externalMessageId: `ext_should_not_send_${suffix}`,
    });

    try {
      await processOutboundJob({
        data: { workspaceId, conversationId: conversation.id, messageId: aiMsg.id },
      });
      await processOutboundJob({
        data: { workspaceId, conversationId: conversation.id, messageId: dispatchingMsg.id },
      });

      expect(sendSpy).not.toHaveBeenCalled();

      const cancelled = await prisma.message.findUniqueOrThrow({ where: { id: aiMsg.id } });
      expect(cancelled.deliveryStatus).toBe('CANCELLED');
    } finally {
      sendSpy.mockRestore();
    }
  });

  it('extracts Composio metadata.connected_account_id in webhook route', async () => {
    const prevSecret = env.COMPOSIO_WEBHOOK_SECRET;
    (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = 'test_composio_secret';

    try {
      const payload = {
        type: 'WHATSAPP_NEW_MESSAGE',
        metadata: {
          connected_account_id: `conn_${suffix}`,
        },
        data: {
          from: '+15551230000',
          text: 'Metadata account id test',
        },
      };
      const raw = JSON.stringify(payload);
      const sig = crypto
        .createHmac('sha256', 'test_composio_secret')
        .update(raw)
        .digest('hex');

      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/composio',
        headers: {
          'content-type': 'application/json',
          'x-composio-signature': sig,
        },
        payload: raw,
      });
      expect(res.statusCode).toBe(200);
      const jobs = await inboundQueue.getJobs(['waiting', 'active', 'delayed', 'completed']);
      const matchedJob = jobs.find((j) => j.data.externalAccountId === `conn_${suffix}`);
      expect(matchedJob).toBeDefined();
    } finally {
      (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = prevSecret;
    }
  });
});
