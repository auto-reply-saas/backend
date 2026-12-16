import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/config/db';
import { registerDashboardGateway } from '../src/realtime/dashboard.gateway';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket';
import { getUploadsRootDir } from '../src/storage/cloudinary.service';
import { processAiReplyJob } from '../src/workers/ai-reply.worker';
import { processInboundJob } from '../src/workers/inbound.worker';
import { aiReplyQueue, outboundQueue } from '../src/workers/queues';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
  testMocks,
} from './setup';

function waitForConnect(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (err) => reject(err));
  });
}

describe('Feature #1: Dual Mode Engine (AI_MODE vs NORMAL_MODE)', () => {
  let app: FastifyInstance;
  let baseUrl = '';
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  let token = '';
  let workspaceId = '';
  let channelId = '';

  beforeAll(async () => {
    app = await createTestApp();
    const io = await initSocketServer(app.server);
    registerDashboardGateway(io, app);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Dual Mode Owner',
        email: `dm-owner-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Dual Mode Clinic ${suffix}`,
      },
    });
    const body = reg.json<{
      token: string;
      user: { id: string };
      workspace: { id: string; operationMode: string; aiEnabled: boolean };
    }>();
    expect(body.workspace.operationMode).toBe('AI_MODE');
    expect(body.workspace.aiEnabled).toBe(true);

    token = body.token;
    workspaceId = body.workspace.id;
    createdUserIds.push(body.user.id);
    createdWorkspaceIds.push(workspaceId);

    const chRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'WEB_WIDGET',
        provider: 'NATIVE',
        name: 'Dual Mode Widget',
      },
    });
    channelId = chRes.json<{ channel: { id: string } }>().channel.id;
  });

  afterAll(async () => {
    await aiReplyQueue.drain(true);
    await outboundQueue.drain(true);
    await closeSocketServer();
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await fs.rm(path.join(getUploadsRootDir(), 'workspaces', workspaceId), {
      recursive: true,
      force: true,
    });
    await app.close();
  });

  it('switches workspace mode globally, syncs aiEnabled, and emits workspace:mode_changed over /dashboard', async () => {
    const socket = ioClient(`${baseUrl}/dashboard`, {
      auth: { token, workspaceId },
      transports: ['websocket'],
      reconnection: false,
    });
    await waitForConnect(socket);

    const modeEvents: Array<{
      workspaceId: string;
      operationMode: string;
      aiEnabled: boolean;
    }> = [];
    socket.on(
      'workspace:mode_changed',
      (payload: { workspaceId: string; operationMode: string; aiEnabled: boolean }) => {
        modeEvents.push(payload);
      },
    );

    const toNormal = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE' },
    });
    expect(toNormal.statusCode).toBe(200);
    const normalWs = toNormal.json<{
      workspace: { operationMode: string; aiEnabled: boolean };
    }>().workspace;
    expect(normalWs.operationMode).toBe('NORMAL_MODE');
    expect(normalWs.aiEnabled).toBe(false);

    await new Promise((r) => setTimeout(r, 250));
    expect(modeEvents).toContainEqual(
      expect.objectContaining({
        workspaceId,
        operationMode: 'NORMAL_MODE',
        aiEnabled: false,
      }),
    );

    // PATCH /workspaces/:id with aiEnabled: true also syncs operationMode -> AI_MODE
    const syncPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { aiEnabled: true },
    });
    expect(syncPatch.statusCode).toBe(200);
    expect(
      syncPatch.json<{ workspace: { operationMode: string; aiEnabled: boolean } }>().workspace
        .operationMode,
    ).toBe('AI_MODE');

    socket.disconnect();
  });

  it('in NORMAL_MODE: saves inbound message, transcribes voice note, emits message:new, and skips AI reply queue', async () => {
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE', applyToAllConversations: true },
    });

    await aiReplyQueue.drain(true);
    const beforeAiCount = await aiReplyQueue.getWaitingCount();

    const socket = ioClient(`${baseUrl}/dashboard`, {
      auth: { token, workspaceId },
      transports: ['websocket'],
      reconnection: false,
    });
    await waitForConnect(socket);

    const updatedConvs: Array<{ id: string; effectiveMode?: string }> = [];
    socket.on('conversation:updated', (p: { conversation?: { id: string; effectiveMode?: string } }) => {
      if (p.conversation) updatedConvs.push(p.conversation);
    });

    // Mock fetch for remote audio download & Whisper transcription
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(Buffer.from('fake-ogg-audio-bytes'), {
          status: 200,
          headers: { 'content-type': 'audio/ogg' },
        }),
    );

    try {
      await processInboundJob({
        data: {
          workspaceId,
          channelId,
          channelType: 'WEB_WIDGET',
          provider: 'NATIVE',
          rawPayload: {
            messageId: `norm_audio_${suffix}`,
            visitorId: `visitor_norm_${suffix}`,
            visitorName: 'Noah Bennett',
            contentType: 'AUDIO',
            text: '[Voice Note]',
            mediaUrl: 'https://cdn.example.com/voice-note.ogg',
            mediaMimeType: 'audio/ogg',
          },
          receivedAt: new Date().toISOString(),
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }

    const afterAiCount = await aiReplyQueue.getWaitingCount();
    expect(afterAiCount).toBe(beforeAiCount);

    const savedMsg = await prisma.message.findFirst({
      where: { workspaceId, externalMessageId: `norm_audio_${suffix}` },
    });
    expect(savedMsg).toBeTruthy();
    expect(savedMsg?.transcript).toBe('Transcribed customer voice note');

    const createdConv = await prisma.conversation.findUnique({
      where: { id: savedMsg!.conversationId },
    });
    expect(createdConv?.modeOverride).toBe('INHERIT');
    expect(createdConv?.aiPaused).toBe(false);

    await new Promise((r) => setTimeout(r, 250));
    expect(
      updatedConvs.some(
        (c) => c.id === savedMsg?.conversationId && c.effectiveMode === 'NORMAL',
      ),
    ).toBe(true);

    // Switching workspace back to AI_MODE auto-activates this INHERIT conversation
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'AI_MODE' },
    });
    const getConvAfterAi = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${savedMsg!.conversationId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(
      getConvAfterAi.json<{ conversation: { effectiveMode: string } }>().conversation
        .effectiveMode,
    ).toBe('AI');

    const aiMessages = await prisma.message.findMany({
      where: { workspaceId, conversationId: savedMsg!.conversationId, senderType: 'AI' },
    });
    expect(aiMessages.length).toBe(0);

    socket.disconnect();
  });

  it('in AI_MODE: enqueues AI reply and auto-pauses to FORCE_NORMAL on manual human reply', async () => {
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'AI_MODE', applyToAllConversations: true },
    });
    await aiReplyQueue.drain(true);

    // 1. Inbound message on Conv A (INHERIT -> AI)
    await processInboundJob({
      data: {
        workspaceId,
        channelId,
        channelType: 'WEB_WIDGET',
        provider: 'NATIVE',
        rawPayload: {
          messageId: `ai_msg_${suffix}`,
          visitorId: `visitor_ai_${suffix}`,
          visitorName: 'Emma Clarke',
          text: 'Do you accept walk-ins?',
        },
        receivedAt: new Date().toISOString(),
      },
    });

    const waitingJobs = await aiReplyQueue.getWaiting();
    expect(waitingJobs.length).toBeGreaterThanOrEqual(1);

    const inboundMsg = await prisma.message.findFirst({
      where: { workspaceId, externalMessageId: `ai_msg_${suffix}` },
    });
    expect(inboundMsg).toBeTruthy();
    const convAId = inboundMsg!.conversationId;

    testMocks.groqChatCreate
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: 'walk_ins',
                requiresHumanHandoff: false,
                confidence: 0.96,
                urgency: 'LOW',
              }),
            },
            finish_reason: 'stop',
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: { content: 'Yes, walk-ins are welcome until 5 PM!', tool_calls: [] },
            finish_reason: 'stop',
          },
        ],
      });

    await processAiReplyJob({
      data: { workspaceId, conversationId: convAId, triggerMessageId: inboundMsg!.id },
    });

    const aiReplies = await prisma.message.findMany({
      where: { workspaceId, conversationId: convAId, senderType: 'AI' },
    });
    expect(aiReplies.length).toBe(1);
    expect(aiReplies[0]?.body).toContain('walk-ins are welcome');

    // 2. Manual human reply sets modeOverride = FORCE_NORMAL
    const humanRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${convAId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { body: 'Human agent checking in!' },
    });
    expect(humanRes.statusCode).toBe(201);

    const convAAfterHuman = await prisma.conversation.findUnique({ where: { id: convAId } });
    expect(convAAfterHuman?.modeOverride).toBe('FORCE_NORMAL');
    expect(convAAfterHuman?.aiPaused).toBe(true);
  });

  it('supports per-conversation overrides, effectiveMode filter, and applyToAllConversations reset', async () => {
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'AI_MODE', applyToAllConversations: false },
    });

    // Create Conv B (INHERIT) via inbound
    await processInboundJob({
      data: {
        workspaceId,
        channelId,
        channelType: 'WEB_WIDGET',
        provider: 'NATIVE',
        rawPayload: {
          messageId: `conv_b_${suffix}`,
          visitorId: `visitor_b_${suffix}`,
          visitorName: 'James Walker',
          text: 'Hello!',
        },
        receivedAt: new Date().toISOString(),
      },
    });
    const convBMsg = await prisma.message.findFirst({
      where: { workspaceId, externalMessageId: `conv_b_${suffix}` },
    });
    const convBId = convBMsg!.conversationId;

    // Toggle workspace NORMAL_MODE -> AI_MODE without applyToAllConversations:
    // Conv B (INHERIT) follows AI_MODE; earlier FORCE_NORMAL conv stays NORMAL
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE', applyToAllConversations: false },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'AI_MODE', applyToAllConversations: false },
    });

    const listAiOnly = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceId}/conversations?effectiveMode=AI`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listAiOnly.statusCode).toBe(200);
    const aiConvs = listAiOnly.json<{
      conversations: Array<{ id: string; modeOverride: string; effectiveMode: string }>;
    }>().conversations;
    expect(aiConvs.some((c) => c.id === convBId && c.effectiveMode === 'AI')).toBe(true);
    expect(aiConvs.some((c) => c.modeOverride === 'FORCE_NORMAL')).toBe(false);

    // Switch Conv B to NORMAL via PATCH .../conversations/:id/mode
    const convBModeRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${convBId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'NORMAL' },
    });
    expect(convBModeRes.statusCode).toBe(200);
    const convBBody = convBModeRes.json<{
      conversation: { modeOverride: string; aiPaused: boolean; effectiveMode: string };
    }>().conversation;
    expect(convBBody.modeOverride).toBe('FORCE_NORMAL');
    expect(convBBody.aiPaused).toBe(true);
    expect(convBBody.effectiveMode).toBe('NORMAL');

    // In NORMAL_MODE workspace, forcing a specific conversation to AI sets FORCE_AI
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE', applyToAllConversations: false },
    });
    const forceAiRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${convBId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { mode: 'AI' },
    });
    expect(forceAiRes.statusCode).toBe(200);
    const forceAiBody = forceAiRes.json<{
      conversation: { modeOverride: string; aiPaused: boolean; effectiveMode: string };
    }>().conversation;
    expect(forceAiBody.modeOverride).toBe('FORCE_AI');
    expect(forceAiBody.aiPaused).toBe(false);
    expect(forceAiBody.effectiveMode).toBe('AI');

    // applyToAllConversations: true resets FORCE_AI back to INHERIT -> NORMAL
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE', applyToAllConversations: true },
    });
    const convBAfterReset = await prisma.conversation.findUnique({ where: { id: convBId } });
    expect(convBAfterReset?.modeOverride).toBe('INHERIT');
    expect(convBAfterReset?.aiPaused).toBe(true);
  });

  it('aborts AI reply before outbound enqueue if switched to NORMAL_MODE mid-generation (race-condition guard)', async () => {
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'AI_MODE', applyToAllConversations: true },
    });
    await outboundQueue.drain(true);

    const contact = await prisma.contact.create({
      data: {
        workspaceId,
        channelType: 'WEB_WIDGET',
        externalId: `race_vis_${suffix}`,
        name: 'Race Visitor',
      },
    });
    const conv = await prisma.conversation.create({
      data: {
        workspaceId,
        channelId,
        contactId: contact.id,
        status: 'OPEN',
        aiPaused: false,
        modeOverride: 'INHERIT',
      },
    });
    const msg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId: conv.id,
        senderType: 'CUSTOMER',
        contentType: 'TEXT',
        body: 'Tell me your pricing',
        deliveryStatus: 'DELIVERED',
      },
    });

    // Classifier runs while workspace is AI_MODE; then during LLM reply generation, user switches workspace to NORMAL_MODE
    testMocks.groqChatCreate
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: 'pricing',
                requiresHumanHandoff: false,
                confidence: 0.95,
                urgency: 'LOW',
              }),
            },
            finish_reason: 'stop',
          },
        ],
      })
      .mockImplementationOnce(async () => {
        await prisma.workspace.update({
          where: { id: workspaceId },
          data: { operationMode: 'NORMAL_MODE', aiEnabled: false },
        });
        return {
          choices: [
            {
              message: { content: 'This reply should be aborted!', tool_calls: [] },
              finish_reason: 'stop',
            },
          ],
        };
      });

    await processAiReplyJob({
      data: { workspaceId, conversationId: conv.id, triggerMessageId: msg.id },
    });

    const aiMessages = await prisma.message.findMany({
      where: { workspaceId, conversationId: conv.id, senderType: 'AI' },
    });
    expect(aiMessages.length).toBe(0);

    const outboundCount = await outboundQueue.getWaitingCount();
    expect(outboundCount).toBe(0);
  });
});
