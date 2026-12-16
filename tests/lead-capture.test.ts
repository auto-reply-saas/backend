import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/config/db';
import { registerDashboardGateway } from '../src/realtime/dashboard.gateway';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket';
import { processInboundJob } from '../src/workers/inbound.worker';
import { processLeadExtractJob } from '../src/workers/lead-extract.worker';
import { aiReplyQueue, leadExtractQueue } from '../src/workers/queues';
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

describe('Feature #3: Smart Lead Capture & Auto-Tagging', () => {
  let app: FastifyInstance;
  let baseUrl = '';
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  let token = '';
  let workspaceId = '';
  let channelId = '';
  let capturedContactId = '';
  let capturedConversationId = '';

  beforeAll(async () => {
    app = await createTestApp();
    const io = await initSocketServer(app.server);
    registerDashboardGateway(io, app);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Lead Owner',
        email: `lead-owner-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Lead Clinic ${suffix}`,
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

    // Put workspace in NORMAL_MODE to verify lead capture still runs in NORMAL_MODE
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/mode`,
      headers: { authorization: `Bearer ${token}` },
      payload: { operationMode: 'NORMAL_MODE' },
    });

    const chRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'WEB_WIDGET',
        provider: 'NATIVE',
        name: 'Lead Widget',
      },
    });
    channelId = chRes.json<{ channel: { id: string } }>().channel.id;
  });

  afterAll(async () => {
    await aiReplyQueue.drain(true);
    await leadExtractQueue.drain(true);
    await closeSocketServer();
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('extracts name, email, tags, and attributes in NORMAL_MODE and emits contact:updated over /dashboard', async () => {
    await aiReplyQueue.drain(true);
    await leadExtractQueue.drain(true);

    const socket = ioClient(`${baseUrl}/dashboard`, {
      auth: { token, workspaceId },
      transports: ['websocket'],
      reconnection: false,
    });
    await waitForConnect(socket);

    const contactUpdates: Array<{
      conversationId: string;
      contact: { id: string; name: string | null; email: string | null; tags: string[] };
    }> = [];
    socket.on(
      'contact:updated',
      (payload: {
        conversationId: string;
        contact: { id: string; name: string | null; email: string | null; tags: string[] };
      }) => {
        contactUpdates.push(payload);
      },
    );

    await processInboundJob({
      data: {
        workspaceId,
        channelId,
        channelType: 'WEB_WIDGET',
        provider: 'NATIVE',
        rawPayload: {
          messageId: `lead_msg_1_${suffix}`,
          visitorId: `visitor_lead_${suffix}`,
          visitorName: `Visitor ${suffix}`,
          text: "Hi, I'm Ayesha, my email is ayesha@example.com, I want to book a dental checkup",
        },
        receivedAt: new Date().toISOString(),
      },
    });

    // NORMAL_MODE must NOT enqueue AI reply, MUST enqueue lead extraction
    expect(await aiReplyQueue.getWaitingCount()).toBe(0);
    const leadJobs = await leadExtractQueue.getDelayedCount();
    const leadWaiting = await leadExtractQueue.getWaitingCount();
    expect(leadJobs + leadWaiting).toBeGreaterThanOrEqual(1);

    const savedMsg = await prisma.message.findFirst({
      where: { workspaceId, externalMessageId: `lead_msg_1_${suffix}` },
    });
    const conv = await prisma.conversation.findUnique({
      where: { id: savedMsg!.conversationId },
    });
    capturedContactId = conv!.contactId;
    capturedConversationId = conv!.id;

    testMocks.groqChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              extractedName: 'Ayesha',
              extractedEmail: 'ayesha@example.com',
              extractedPhone: '+923001234567',
              tags: ['Appointment', 'Hot Lead'],
              attributes: { serviceInterest: 'dental checkup', city: 'Lahore' },
            }),
          },
          finish_reason: 'stop',
        },
      ],
    });

    await processLeadExtractJob({
      data: {
        workspaceId,
        conversationId: capturedConversationId,
        contactId: capturedContactId,
      },
    });

    const updatedContact = await prisma.contact.findUnique({
      where: { id: capturedContactId },
    });
    expect(updatedContact?.name).toBe('Ayesha');
    expect(updatedContact?.email).toBe('ayesha@example.com');
    expect(updatedContact?.phone).toBe('+923001234567');
    expect(updatedContact?.tags).toEqual(['Appointment', 'Hot Lead']);
    expect(
      (updatedContact?.metadata as { leadAttributes?: Record<string, string> })
        ?.leadAttributes,
    ).toEqual({
      serviceInterest: 'dental checkup',
      city: 'Lahore',
    });

    await new Promise((r) => setTimeout(r, 250));
    expect(contactUpdates).toContainEqual(
      expect.objectContaining({
        conversationId: capturedConversationId,
        contact: expect.objectContaining({
          id: capturedContactId,
          name: 'Ayesha',
          email: 'ayesha@example.com',
        }),
      }),
    );

    socket.disconnect();
  });

  it('merges new tags non-destructively with case-insensitive deduplication and preserves verified name/email', async () => {
    testMocks.groqChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              extractedName: 'Different Alias',
              extractedEmail: null,
              extractedPhone: null,
              tags: ['appointment', 'Pricing Inquiry'],
              attributes: { budget: '$300' },
            }),
          },
          finish_reason: 'stop',
        },
      ],
    });

    await processLeadExtractJob({
      data: {
        workspaceId,
        conversationId: capturedConversationId,
        contactId: capturedContactId,
      },
    });

    const merged = await prisma.contact.findUnique({
      where: { id: capturedContactId },
    });
    expect(merged?.name).toBe('Ayesha');
    expect(merged?.email).toBe('ayesha@example.com');
    expect(merged?.tags).toEqual(['Appointment', 'Hot Lead', 'Pricing Inquiry']);
    expect(
      (merged?.metadata as { leadAttributes?: Record<string, string> })?.leadAttributes,
    ).toEqual({
      serviceInterest: 'dental checkup',
      city: 'Lahore',
      budget: '$300',
    });
  });

  it('filters contacts by tag via GET /contacts?tag=... and updates tags via PATCH /contacts/:id', async () => {
    await prisma.contact.create({
      data: {
        workspaceId,
        channelType: 'WEB_WIDGET',
        externalId: `other_vis_${suffix}`,
        name: 'Other Person',
        tags: ['Support'],
      },
    });

    const filteredRes = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceId}/contacts?tag=Appointment`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(filteredRes.statusCode).toBe(200);
    const filteredContacts = filteredRes.json<{ contacts: Array<{ id: string }> }>().contacts;
    expect(filteredContacts.map((c) => c.id)).toEqual([capturedContactId]);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceId}/contacts/${capturedContactId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { tags: ['Appointment', 'VIP'] },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json<{ contact: { tags: string[] } }>().contact.tags).toEqual([
      'Appointment',
      'VIP',
    ]);
  });
});
