import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adapterRegistry } from '../src/adapters/registry';
import { prisma } from '../src/config/db';
import { env } from '../src/config/env';
import { channelIdentity } from '../src/modules/channels/channel-identity';
import { conversationsService } from '../src/modules/conversations/conversations.service';
import { redis } from '../src/config/redis';
import { processChannelLifecycle } from '../src/modules/channels/channel-lifecycle.runner';
import { CHANNEL_MAX_ATTEMPTS } from '../src/modules/channels/channel-lifecycle.state';
import { processInboundJob } from '../src/workers/inbound.worker';
import { inboundQueue } from '../src/workers/queues';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
  testMocks,
} from './setup';

describe('Composio Integration Security & Reliability Hardening', () => {
  let app: FastifyInstance;
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];
  const suffix = crypto.randomBytes(4).toString('hex');

  let tokenA = '';
  let workspaceAId = '';
  let tokenB = '';
  let workspaceBId = '';

  const prevComposioKey = env.COMPOSIO_API_KEY;
  const prevWebhookSecret = env.COMPOSIO_WEBHOOK_SECRET;

  beforeAll(async () => {
    (env as { COMPOSIO_API_KEY: string }).COMPOSIO_API_KEY = 'ak_test_hardening_key';
    (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET =
      'whsec_hardening_secret';

    app = await createTestApp();

    const regA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Owner A',
        email: `hardening-a-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Hardening WS A ${suffix}`,
      },
    });
    const bodyA = regA.json<{
      token: string;
      user: { id: string };
      workspace: { id: string };
    }>();
    tokenA = bodyA.token;
    workspaceAId = bodyA.workspace.id;
    createdUserIds.push(bodyA.user.id);
    createdWorkspaceIds.push(workspaceAId);

    const regB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Owner B',
        email: `hardening-b-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Hardening WS B ${suffix}`,
      },
    });
    const bodyB = regB.json<{
      token: string;
      user: { id: string };
      workspace: { id: string };
    }>();
    tokenB = bodyB.token;
    workspaceBId = bodyB.workspace.id;
    createdUserIds.push(bodyB.user.id);
    createdWorkspaceIds.push(workspaceBId);
  });

  afterAll(async () => {
    (env as { COMPOSIO_API_KEY: string }).COMPOSIO_API_KEY = prevComposioKey;
    (env as { COMPOSIO_WEBHOOK_SECRET: string }).COMPOSIO_WEBHOOK_SECRET = prevWebhookSecret;
    await inboundQueue.drain(true);
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('rejects cross-workspace, inactive, unverifiable, invalid-ID, and toolkit-mismatched Composio connections', async () => {
    // 1. Cross-workspace account on POST /channels -> 403
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_owned_by_b_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceBId,
      toolkit: { slug: 'whatsapp' },
    });
    const crossCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        type: 'WHATSAPP',
        provider: 'COMPOSIO',
        name: 'Stolen WhatsApp',
        externalAccountId: `conn_owned_by_b_${suffix}`,
      },
    });
    expect(crossCreate.statusCode).toBe(403);

    // 2. Unverifiable ownership (missing userId/entityId) -> 403
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_no_owner_${suffix}`,
      status: 'ACTIVE',
      toolkit: { slug: 'whatsapp' },
    });
    const noOwnerRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: `conn_no_owner_${suffix}`,
        toolkit: 'whatsapp',
        channelType: 'WHATSAPP',
      },
    });
    expect(noOwnerRes.statusCode).toBe(403);

    // 3. Inactive account -> 400
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_inactive_${suffix}`,
      status: 'INACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'whatsapp' },
    });
    const inactiveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        type: 'WHATSAPP',
        provider: 'COMPOSIO',
        name: 'Inactive WA',
        externalAccountId: `conn_inactive_${suffix}`,
      },
    });
    expect(inactiveRes.statusCode).toBe(400);

    // 4. Explicit invalid connectionId (never falls back to list()) -> 400
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce(null);
    testMocks.composioConnectedAccountsList.mockResolvedValueOnce({
      items: [
        {
          id: `conn_other_active_${suffix}`,
          status: 'ACTIVE',
          userId: workspaceAId,
          toolkit: { slug: 'whatsapp' },
        },
      ],
    });
    const invalidIdSync = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: `conn_does_not_exist_${suffix}`,
        toolkit: 'whatsapp',
        channelType: 'WHATSAPP',
      },
    });
    expect(invalidIdSync.statusCode).toBe(400);

    // 5. Toolkit and channel-type mismatch (gmail under WHATSAPP) -> 400
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_mismatch_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'gmail' },
    });
    const mismatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        type: 'WHATSAPP',
        provider: 'COMPOSIO',
        name: 'Mismatched WA',
        externalAccountId: `conn_mismatch_${suffix}`,
      },
    });
    expect(mismatchRes.statusCode).toBe(400);
  });

  it('enforces ownership on PATCH /channels/:id and handles concurrent duplicate registrations safely', async () => {
    const validConnId = `conn_wa_valid_${suffix}`;
    testMocks.composioConnectedAccountsGet.mockResolvedValue({
      id: validConnId,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'whatsapp' },
      authConfig: { id: 'ac_wa' },
    });

    // Concurrent duplicate registration: one succeeds (201), one gets 409 Conflict
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/workspaces/${workspaceAId}/channels`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          type: 'WHATSAPP',
          provider: 'COMPOSIO',
          name: 'Concurrent WA 1',
          externalAccountId: validConnId,
        },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/workspaces/${workspaceAId}/channels`,
        headers: { authorization: `Bearer ${tokenA}` },
        payload: {
          type: 'WHATSAPP',
          provider: 'COMPOSIO',
          name: 'Concurrent WA 2',
          externalAccountId: validConnId,
        },
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const createdId =
      (r1.statusCode === 201 ? r1 : r2).json<{ channel: { id: string } }>().channel.id;

    // Workspace B also cannot register the same externalAccountId even via DB
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: validConnId,
      status: 'ACTIVE',
      userId: workspaceBId,
      toolkit: { slug: 'whatsapp' },
    });
    const dupAcrossWs = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceBId}/channels`,
      headers: { authorization: `Bearer ${tokenB}` },
      payload: {
        type: 'WHATSAPP',
        provider: 'COMPOSIO',
        name: 'Duplicate Across WS',
        externalAccountId: validConnId,
      },
    });
    expect(dupAcrossWs.statusCode).toBe(409);

    // PATCH /channels/:id cannot bypass ownership validation
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_b_hijack_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceBId,
      toolkit: { slug: 'whatsapp' },
    });
    const patchBypass = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceAId}/channels/${createdId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        externalAccountId: `conn_b_hijack_${suffix}`,
      },
    });
    expect(patchBypass.statusCode).toBe(403);
  });

  it('syncs Composio triggers idempotently and records trigger failures visibly in metadata', async () => {
    const igConnId = `conn_ig_sync_${suffix}`;
    testMocks.composioConnectedAccountsGet.mockResolvedValue({
      id: igConnId,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'instagram' },
      authConfig: { id: 'ac_ig' },
    });

    // First sync: no active trigger yet -> creates one
    testMocks.composioTriggersListActive.mockResolvedValueOnce({ items: [] });
    testMocks.composioTriggersCreate.mockResolvedValueOnce({ triggerId: 'trg_ig_1' });

    const sync1 = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: igConnId,
        toolkit: 'instagram',
        channelType: 'INSTAGRAM',
      },
    });
    expect(sync1.statusCode).toBe(200);
    expect(testMocks.composioTriggersCreate).toHaveBeenCalledTimes(1);
    const meta1 = sync1.json<{ channel: { metadata: Record<string, unknown> } }>().channel
      .metadata;
    expect(meta1.triggerStatus).toBe('ACTIVE');
    expect(meta1.triggerId).toBe('trg_ig_1');

    // Second sync: active trigger already exists -> does NOT call create again
    testMocks.composioTriggersCreate.mockClear();
    testMocks.composioTriggersListActive.mockResolvedValueOnce({
      items: [
        {
          id: 'trg_ig_1',
          connectedAccountId: igConnId,
          disabledAt: null,
          triggerName: 'INSTAGRAM_NEW_MESSAGE',
        },
      ],
    });

    const sync2 = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: igConnId,
        toolkit: 'instagram',
        channelType: 'INSTAGRAM',
      },
    });
    expect(sync2.statusCode).toBe(200);
    expect(testMocks.composioTriggersCreate).not.toHaveBeenCalled();

    // Third sync: trigger creation fails -> recorded as FAILED with triggerError
    testMocks.composioTriggersListActive.mockResolvedValueOnce({ items: [] });
    testMocks.composioTriggersCreate.mockRejectedValueOnce(
      new Error('Trigger quota exceeded'),
    );

    const sync3 = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: igConnId,
        toolkit: 'instagram',
        channelType: 'INSTAGRAM',
      },
    });
    expect(sync3.statusCode).toBe(200);
    const meta3 = sync3.json<{ channel: { metadata: Record<string, unknown> } }>().channel
      .metadata;
    expect(meta3.triggerStatus).toBe('FAILED');
    expect(meta3.triggerError).toContain('not confirmed');
    expect(sync3.json().channel.isActive).toBe(false);
    const failedChannelId = sync3.json().channel.id as string;
    // Simulate cooldown/lease expiry using only this test's isolated Redis key.
    await redis.del('composio:trigger:lock:' + igConnId);
    await prisma.channelLifecycle.update({ where: { channelId: failedChannelId }, data: { nextAttemptAt: new Date(0) } });
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({ id: igConnId, status: 'ACTIVE', userId: workspaceAId, toolkit: { slug: 'instagram' } });
    testMocks.composioTriggersListActive.mockResolvedValueOnce({ items: [{ id: 'trg_ig_1', disabledAt: null }] });
    await processChannelLifecycle(failedChannelId);
    expect((await prisma.channel.findUniqueOrThrow({ where: { id: failedChannelId } })).isActive).toBe(true);
  });

  it('routes generic POST /webhooks/composio end-to-end to WhatsApp, Instagram, Gmail, and metadata-only accounts, while rejecting conflicting IDs', async () => {
    const gmailConnId = `conn_gmail_route_${suffix}`;
    await prisma.channel.create({
      data: {
        workspaceId: workspaceAId,
        type: 'EMAIL',
        provider: 'COMPOSIO',
        name: 'Gmail Route',
        externalAccountId: gmailConnId,
        isActive: true,
        metadata: {
          toolkit: 'gmail',
          composioEntityId: workspaceAId,
          composioConnectionId: gmailConnId,
        },
      },
    });

    const sendSignedGenericWebhook = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const sig = crypto
        .createHmac('sha256', 'whsec_hardening_secret')
        .update(raw)
        .digest('hex');
      return app.inject({
        method: 'POST',
        url: '/webhooks/composio',
        headers: {
          'content-type': 'application/json',
          'x-composio-signature': sig,
        },
        payload: raw,
      });
    };

    // 1. Conflicting account IDs -> 400
    const conflictRes = await sendSignedGenericWebhook({
      type: 'WHATSAPP_NEW_MESSAGE',
      data: { connectedAccountId: `conn_wa_valid_${suffix}`, text: 'Conflict' },
      metadata: { connected_account_id: gmailConnId },
    });
    expect(conflictRes.statusCode).toBe(400);

    // 2. Generic webhook for WhatsApp (metadata-only account ID) -> full inbound path
    const waPayload = {
      type: 'WHATSAPP_NEW_MESSAGE',
      metadata: {
        connected_account_id: `conn_wa_valid_${suffix}`,
      },
      data: {
        id: `ext_wa_generic_${suffix}`,
        from: `+1555100${suffix.slice(0, 4)}`,
        senderName: 'Generic WA User',
        text: 'Hello via generic Composio webhook!',
      },
    };
    const waHookRes = await sendSignedGenericWebhook(waPayload);
    expect(waHookRes.statusCode).toBe(200);

    const queuedJobs = await inboundQueue.getJobs(['waiting', 'active', 'delayed', 'completed']);
    const waJob = queuedJobs.find(
      (j) => j.data.externalAccountId === `conn_wa_valid_${suffix}`,
    );
    expect(waJob).toBeDefined();
    expect(waJob?.data.channelType).toBeUndefined();

    await processInboundJob({ data: waJob!.data });

    const waSaved = await prisma.message.findFirst({
      where: {
        workspaceId: workspaceAId,
        externalMessageId: `ext_wa_generic_${suffix}`,
      },
      include: { conversation: { include: { channel: true, contact: true } } },
    });
    expect(waSaved).toBeTruthy();
    expect(waSaved?.body).toBe('Hello via generic Composio webhook!');
    expect(waSaved?.conversation.channel.type).toBe('WHATSAPP');

    // 3. Generic webhook for Gmail -> full inbound path
    const gmailPayload = {
      type: 'GMAIL_NEW_GMAIL_MESSAGE',
      data: {
        connectedAccountId: gmailConnId,
        id: `ext_gmail_generic_${suffix}`,
        senderEmail: `patient-${suffix}@example.com`,
        text: 'Appointment inquiry via Gmail',
      },
    };
    const gmailHookRes = await sendSignedGenericWebhook(gmailPayload);
    expect(gmailHookRes.statusCode).toBe(200);

    const jobsAfterGmail = await inboundQueue.getJobs([
      'waiting',
      'active',
      'delayed',
      'completed',
    ]);
    const gmailJob = jobsAfterGmail.find((j) => j.data.externalAccountId === gmailConnId);
    expect(gmailJob).toBeDefined();

    await processInboundJob({ data: gmailJob!.data });

    const gmailSaved = await prisma.message.findFirst({
      where: {
        workspaceId: workspaceAId,
        externalMessageId: `ext_gmail_generic_${suffix}`,
      },
      include: { conversation: { include: { channel: true } } },
    });
    expect(gmailSaved).toBeTruthy();
    expect(gmailSaved?.conversation.channel.type).toBe('EMAIL');

    // 4. Generic webhook for Instagram -> full inbound path (Channel -> Contact -> Conversation -> Message)
    const igConnId = `conn_ig_sync_${suffix}`;
    const igPayload = {
      type: 'INSTAGRAM_NEW_MESSAGE',
      metadata: {
        connected_account_id: igConnId,
      },
      data: {
        id: `ext_ig_generic_${suffix}`,
        sender_id: `ig_user_${suffix}`,
        senderName: 'Instagram Visitor',
        text: 'DM via generic Composio webhook!',
      },
    };
    const igHookRes = await sendSignedGenericWebhook(igPayload);
    expect(igHookRes.statusCode).toBe(200);

    const jobsAfterIg = await inboundQueue.getJobs([
      'waiting',
      'active',
      'delayed',
      'completed',
    ]);
    const igJob = jobsAfterIg.find((j) => j.data.externalAccountId === igConnId);
    expect(igJob).toBeDefined();

    await processInboundJob({ data: igJob!.data });

    const igSaved = await prisma.message.findFirst({
      where: {
        workspaceId: workspaceAId,
        externalMessageId: `ext_ig_generic_${suffix}`,
      },
      include: { conversation: { include: { channel: true, contact: true } } },
    });
    expect(igSaved).toBeTruthy();
    expect(igSaved?.body).toBe('DM via generic Composio webhook!');
    expect(igSaved?.conversation.channel.type).toBe('INSTAGRAM');
    expect(igSaved?.conversation.contact.channelType).toBe('INSTAGRAM');
  });

  it('preserves existing channel and conversation history when syncing a second account of the same toolkit', async () => {
    const firstConnId = `conn_wa_valid_${suffix}`;
    const secondConnId = `conn_wa_second_${suffix}`;

    const firstChannelBefore = await prisma.channel.findFirstOrThrow({
      where: { workspaceId: workspaceAId, externalAccountId: firstConnId },
      include: { _count: { select: { conversations: true } } },
    });
    expect(firstChannelBefore._count.conversations).toBeGreaterThan(0);

    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: secondConnId,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'whatsapp' },
      authConfig: { id: 'ac_wa_2' },
    });
    testMocks.composioTriggersListActive.mockResolvedValueOnce({ items: [] });
    testMocks.composioTriggersCreate.mockResolvedValueOnce({ triggerId: 'trg_wa_2' });

    const secondSync = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels/composio/sync`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        connectionId: secondConnId,
        toolkit: 'whatsapp',
        channelType: 'WHATSAPP',
        displayName: 'Second WhatsApp Line',
      },
    });
    expect(secondSync.statusCode).toBe(200);
    const secondChannelId = secondSync.json<{ channel: { id: string } }>().channel.id;
    expect(secondChannelId).not.toBe(firstChannelBefore.id);

    const firstChannelAfter = await prisma.channel.findUniqueOrThrow({
      where: { id: firstChannelBefore.id },
      include: { _count: { select: { conversations: true } } },
    });
    expect(firstChannelAfter.externalAccountId).toBe(firstConnId);
    expect(firstChannelAfter._count.conversations).toBe(
      firstChannelBefore._count.conversations,
    );
  });

  it('handles trigger disconnect/reconnection lifecycle and fails closed in sendMessage/executeAction on unverified accounts', async () => {
    const igChannel = await prisma.channel.findFirstOrThrow({
      where: { workspaceId: workspaceAId, externalAccountId: `conn_ig_sync_${suffix}` },
    });

    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({ id: igChannel.externalAccountId,
      status: 'ACTIVE', userId: workspaceAId, toolkit: { slug: 'instagram' } });
    // Deactivate -> disables active trigger
    testMocks.composioTriggersListActive.mockResolvedValueOnce({
      items: [
        {
          id: 'trg_ig_1',
          connectedAccountId: igChannel.externalAccountId!,
          disabledAt: null,
          triggerName: 'INSTAGRAM_NEW_MESSAGE',
        },
      ],
    });
    const deactivateRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceAId}/channels/${igChannel.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { isActive: false },
    });
    expect(deactivateRes.statusCode).toBe(200);
    expect(testMocks.composioTriggersDisable).toHaveBeenCalledWith('trg_ig_1', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const deactivatedMeta = deactivateRes.json<{
      channel: { isActive: boolean; metadata: Record<string, unknown> };
    }>().channel;
    expect(deactivatedMeta.isActive).toBe(false);
    expect(deactivatedMeta.metadata.triggerStatus).toBe('DISABLED');

    // Reconnect -> validates ownership & re-enables disabled trigger
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: igChannel.externalAccountId!,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'instagram' },
    });
    testMocks.composioTriggersListActive.mockResolvedValueOnce({
      items: [
        {
          id: 'trg_ig_1',
          connectedAccountId: igChannel.externalAccountId!,
          disabledAt: '2026-12-16T00:00:00Z',
          triggerName: 'INSTAGRAM_NEW_MESSAGE',
        },
      ],
    });
    const reconnectRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceAId}/channels/${igChannel.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { isActive: true },
    });
    expect(reconnectRes.statusCode).toBe(200);
    expect(testMocks.composioTriggersEnable).toHaveBeenCalledWith('trg_ig_1', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const reconnectedMeta = reconnectRes.json<{
      channel: { isActive: boolean; metadata: Record<string, unknown> };
    }>().channel;
    expect(reconnectedMeta.isActive).toBe(true);
    expect(reconnectedMeta.metadata.triggerStatus).toBe('ACTIVE');

    // Negative test: sendMessage and executeAction fail closed when account verification fails
    const adapter = adapterRegistry.getAdapter('INSTAGRAM', 'COMPOSIO');
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce(null);
    await expect(
      adapter.sendMessage(
        {
          conversationId: 'conv_test',
          recipientExternalId: 'ig_user_1',
          contentType: 'TEXT',
          text: 'Should not send',
        },
        {
          channelId: igChannel.id,
          workspaceId: workspaceAId,
          channelType: 'INSTAGRAM',
          provider: 'COMPOSIO',
          externalAccountId: igChannel.externalAccountId!,
          config: { connectedAccountId: igChannel.externalAccountId! },
        },
      ),
    ).rejects.toThrow(/not found or could not be verified/i);

    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: igChannel.externalAccountId!,
      status: 'ACTIVE',
      userId: workspaceBId,
      toolkit: { slug: 'instagram' },
    });
    await expect(
      adapter.executeAction(
        {
          actionName: 'INSTAGRAM_SEND_TEXT_MESSAGE',
          params: { text: 'Should not execute' },
        },
        {
          channelId: igChannel.id,
          workspaceId: workspaceAId,
          channelType: 'INSTAGRAM',
          provider: 'COMPOSIO',
          externalAccountId: igChannel.externalAccountId!,
          config: { connectedAccountId: igChannel.externalAccountId! },
        },
      ),
    ).rejects.toThrow(/belongs to another workspace/i);
    expect(testMocks.composioToolsExecute).not.toHaveBeenCalled();
  });

  it('rejects replacing an authorized account with history, but permits renaming and separate connections', async () => {
    const original = await prisma.channel.findFirstOrThrow({
      where: { workspaceId: workspaceAId, externalAccountId: 'conn_wa_valid_' + suffix },
      include: { conversations: { include: { messages: true } } },
    });
    expect(original.conversations.flatMap((c) => c.messages).length).toBeGreaterThan(0);
    const other = 'conn_wa_identity_' + suffix;
    const headers = { authorization: 'Bearer ' + tokenA };
    const url = '/api/v1/workspaces/' + workspaceAId + '/channels/' + original.id;
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: other, status: 'ACTIVE', userId: workspaceAId, toolkit: { slug: 'whatsapp' },
    });
    const swapped = await app.inject({ method: 'PATCH', url, headers, payload: { externalAccountId: other } });
    expect(swapped.statusCode).toBe(409);
    expect(swapped.json().error.code).toBe('CHANNEL_IDENTITY_CONFLICT');
    const renamed = await app.inject({ method: 'PATCH', url, headers, payload: { name: 'Renamed support' } });
    expect(renamed.statusCode).toBe(200);
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: other, status: 'ACTIVE', userId: workspaceAId, toolkit: { slug: 'whatsapp' },
    });
    const connected = await app.inject({
      method: 'POST', url: '/api/v1/workspaces/' + workspaceAId + '/channels/composio/sync',
      headers, payload: { connectionId: other, channelType: 'WHATSAPP' },
    });
    expect(connected.statusCode).toBe(200);
    expect(connected.json().channel.id).not.toBe(original.id);
    const final = await prisma.channel.findUniqueOrThrow({
      where: { id: original.id }, include: { conversations: { include: { messages: true } } },
    });
    expect(final.externalAccountId).toBe(original.externalAccountId);
    expect(final.conversations.flatMap((c) => c.messages.map((m) => m.id)).sort())
      .toEqual(original.conversations.flatMap((c) => c.messages.map((m) => m.id)).sort());
  });

  it('reports partial external disable and still blocks inbound to the locally disabled channel', async () => {
    const id = 'conn_ig_disable_' + suffix;
    const channel = await prisma.channel.create({ data: {
      workspaceId: workspaceAId, type: 'INSTAGRAM', provider: 'COMPOSIO', name: 'Partial disable', externalAccountId: id,
    } });
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({ id, status: 'ACTIVE', userId: workspaceAId, toolkit: { slug: 'instagram' } });
    testMocks.composioTriggersListActive.mockResolvedValueOnce({
      items: [{ id: 'trigger-part-one', disabledAt: null }, { id: 'trigger-part-two', disabledAt: null }],
    });
    testMocks.composioTriggersDisable.mockResolvedValueOnce({ status: 'success' }).mockRejectedValueOnce(new Error('offline'));
    const response = await app.inject({
      method: 'PATCH', url: '/api/v1/workspaces/' + workspaceAId + '/channels/' + channel.id,
      headers: { authorization: 'Bearer ' + tokenA }, payload: { isActive: false },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().channel).toMatchObject({
      isActive: false, metadata: { triggerStatus: 'PARTIAL', triggerFailedCount: 1 },
    });
    const externalMessageId = 'ignored-inbound-' + suffix;
    await processInboundJob({ data: {
      provider: 'COMPOSIO', externalAccountId: id,
      receivedAt: new Date().toISOString(), rawPayload: { data: { id: externalMessageId, from: 'sender', text: 'Hello' } },
    } });
    expect(await prisma.message.count({ where: { workspaceId: workspaceAId, externalMessageId } })).toBe(0);
  });


  it('serializes first account binding against incoming conversation creation', async () => {
    const channel = await prisma.channel.create({ data: {
      workspaceId: workspaceAId, type: 'WHATSAPP', provider: 'NATIVE', name: 'Unbound race',
    } });
    const contact = await prisma.contact.create({ data: {
      workspaceId: workspaceAId, channelType: 'WHATSAPP', externalId: 'race-contact-' + suffix,
    } });
    const [patch, conversation] = await Promise.all([
      app.inject({
        method: 'PATCH', url: '/api/v1/workspaces/' + workspaceAId + '/channels/' + channel.id,
        headers: { authorization: 'Bearer ' + tokenA }, payload: { externalAccountId: 'race-account-' + suffix },
      }),
      conversationsService.findOrCreateForInbound({
        workspaceId: workspaceAId, channelId: channel.id, contactId: contact.id,
        preview: 'Racing the bind', expectedIdentity: channelIdentity(channel, {}),
      }),
    ]);
    expect([200, 409]).toContain(patch.statusCode);
    const saved = await prisma.channel.findUniqueOrThrow({
      where: { id: channel.id }, include: { conversations: true },
    });
    if (patch.statusCode === 200) {
      expect(conversation).toBeNull();
      expect(saved.externalAccountId).toBe('race-account-' + suffix);
      expect(saved.conversations).toHaveLength(0);
    } else {
      expect(conversation).not.toBeNull();
      expect(saved.externalAccountId).toBeNull();
      expect(saved.conversations).toHaveLength(1);
    }
  });

  it('commits local disable before external calls and fences stale activation', async () => {
    const id = 'conn_lifecycle_race_' + suffix;
    const channel = await prisma.channel.create({ data: {
      workspaceId: workspaceAId, type: 'INSTAGRAM', provider: 'COMPOSIO', name: 'Lifecycle race', externalAccountId: id,
    } });
    const remote = adapterRegistry.getComposioAdapter();
    const auth = vi.spyOn(remote, 'validateWorkspaceConnection').mockResolvedValue({
      connectedAccountId: id, toolkit: 'instagram', authConfigId: null, status: 'ACTIVE', composioEntityId: workspaceAId,
    });
    let enter: () => void = () => {};
    let finish: () => void = () => {};
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const activation = vi.spyOn(remote, 'ensureInboundTrigger').mockImplementationOnce(async ({ beforeMutation }) => {
      await beforeMutation?.();
      enter();
      await held;
      return { triggerStatus: 'ACTIVE', triggerSlug: 'INSTAGRAM_NEW_MESSAGE', triggerId: 'old-enable', triggerError: null };
    });
    const disable = vi.spyOn(remote, 'disableInboundTriggers').mockImplementationOnce(async () => {
      const record = await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
      expect(record.isActive).toBe(false);
      return { status: 'DISABLED', disabledCount: 1, failedCount: 0, error: null };
    });
    const url = '/api/v1/workspaces/' + workspaceAId + '/channels/' + channel.id;
    const headers = {authorization: 'Bearer ' + tokenA};
    const enabling = app.inject({ method: 'PATCH', url, headers, payload: { isActive: true } });
    try {
      await entered;
      const ending = await app.inject({ method: 'PATCH', url, headers, payload: { isActive: false } });
      expect(ending.statusCode).toBe(200);
      expect(ending.json().channel.isActive).toBe(false);
      expect(disable).not.toHaveBeenCalled();
      const intent = await prisma.channelLifecycle.findUniqueOrThrow({ where: { channelId: channel.id } });
      expect(intent.desired).toBe('DEACTIVATE');
      finish();
      await enabling;
      await processChannelLifecycle(channel.id);
      expect(disable).toHaveBeenCalledTimes(1);
      expect(await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } }))
        .toMatchObject({ isActive: false, metadata: { triggerStatus: 'DISABLED' } });
      expect(await prisma.channelLifecycle.findUniqueOrThrow({ where: { channelId: channel.id } }))
        .toMatchObject({ version: intent.version, status: 'SUCCEEDED', desired: 'DEACTIVATE' });
    } finally {
      finish();
      await enabling;
      auth.mockRestore(); activation.mockRestore(); disable.mockRestore();
    }
  });


  it('seals concurrent recovery at the retry limit and permits a newly authorized attempt', async () => {
    const id = 'conn_lifecycle_budget_' + suffix;
    const channel = await prisma.channel.create({ data: {
      workspaceId: workspaceAId, type: 'INSTAGRAM', provider: 'COMPOSIO', name: 'Retry budget',
      externalAccountId: id, isActive: false,
    } });
    const initial = await prisma.channelLifecycle.create({ data: {
      workspaceId: workspaceAId, channelId: channel.id, operationId: 'budget-' + suffix,
      desired: 'DEACTIVATE', requestedAt: new Date(0), status: 'RUNNING',
      attemptCount: CHANNEL_MAX_ATTEMPTS, leaseExpiresAt: new Date(0), claimId: 'expired', verifyAfterAt: new Date(0),
    } });
    const remote = adapterRegistry.getComposioAdapter();
    const auth = vi.spyOn(remote, 'validateWorkspaceConnection').mockResolvedValue({
      connectedAccountId: id, toolkit: 'instagram', authConfigId: null, status: 'ACTIVE', composioEntityId: workspaceAId,
    });
    const disable = vi.spyOn(remote, 'disableInboundTriggers').mockResolvedValue({
      status: 'DISABLED', disabledCount: 0, failedCount: 0, error: null,
    });
    try {
      await Promise.all(Array.from({ length: 6 }, () => processChannelLifecycle(channel.id)));
      expect(auth).not.toHaveBeenCalled();
      expect(disable).not.toHaveBeenCalled();
      expect(await prisma.channelLifecycle.findUniqueOrThrow({ where: { channelId: channel.id } }))
        .toMatchObject({ status: 'FAILED', attemptCount: CHANNEL_MAX_ATTEMPTS, claimId: null, nextAttemptAt: null, verifyAfterAt: null });
      const response = await app.inject({
        method: 'PATCH', url: '/api/v1/workspaces/' + workspaceAId + '/channels/' + channel.id,
        headers: { authorization: 'Bearer ' + tokenA }, payload: { isActive: false },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().channel.isActive).toBe(false);
      const current = await prisma.channelLifecycle.findUniqueOrThrow({ where: { channelId: channel.id } });
      expect(current.operationId).not.toBe(initial.operationId);
      expect(current).toMatchObject({ status: 'SUCCEEDED', desired: 'DEACTIVATE', version: initial.version + 1, attemptCount: 1 });
      expect(disable).toHaveBeenCalledTimes(1);
    } finally { auth.mockRestore(); disable.mockRestore(); }
  });

  it('archives a disconnected channel and reconnects its original identity and history', async () => {
    const id = 'conn_archive_' + suffix;
    const channel = await prisma.channel.create({ data: {
      workspaceId: workspaceAId, type: 'INSTAGRAM', provider: 'COMPOSIO', name: 'Archive test', externalAccountId: id,
    } });
    const contact = await prisma.contact.create({ data: { workspaceId: workspaceAId, channelType: 'INSTAGRAM', externalId: id } });
    const conversation = await prisma.conversation.create({ data: { workspaceId: workspaceAId, channelId: channel.id, contactId: contact.id } });
    const message = await prisma.message.create({ data: { workspaceId: workspaceAId, conversationId: conversation.id,
      senderType: 'CUSTOMER', body: 'Keep this history', deliveryStatus: 'DELIVERED' } });
    const remote = adapterRegistry.getComposioAdapter();
    const auth = vi.spyOn(remote, 'validateWorkspaceConnection').mockResolvedValue({
      connectedAccountId: id, toolkit: 'instagram', authConfigId: null, status: 'ACTIVE', composioEntityId: workspaceAId,
    });
    const disable = vi.spyOn(remote, 'disableInboundTriggers').mockResolvedValue({ status: 'DISABLED', disabledCount: 1, failedCount: 0, error: null });
    const enable = vi.spyOn(remote, 'ensureInboundTrigger').mockResolvedValue({
      triggerStatus: 'ACTIVE', triggerSlug: 'INSTAGRAM_NEW_MESSAGE', triggerId: 'restored', triggerError: null,
    });
    const base = '/api/v1/workspaces/' + workspaceAId + '/channels';
    const headers = {authorization: 'Bearer ' + tokenA};
    try {
      const removed = await app.inject({ method: 'DELETE', url: base + '/' + channel.id, headers });
      expect(removed.statusCode).toBe(204);
      expect(await prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })).toMatchObject({
        isActive: false, disconnectedAt: expect.any(Date),
      });
      expect((await app.inject({ method: 'GET', url: base + '/' + channel.id, headers })).statusCode).toBe(404);
      const restored = await app.inject({ method: 'POST', url: base + '/composio/sync', headers,
        payload: { connectionId: id, channelType: 'INSTAGRAM' } });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().channel).toMatchObject({ id: channel.id, disconnectedAt: null, isActive: true });
      expect(await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ conversationId: conversation.id });
    } finally {
      auth.mockRestore(); disable.mockRestore(); enable.mockRestore();
    }
  });

});
