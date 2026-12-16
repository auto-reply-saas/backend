import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentRunner } from '../src/ai/agent.runner';
import { prisma } from '../src/config/db';
import { channelIdentity } from '../src/modules/channels/channel-identity';
import { channelsService } from '../src/modules/channels/channels.service';
import { contactsService } from '../src/modules/contacts/contacts.service';
import { conversationsService } from '../src/modules/conversations/conversations.service';
import { outboundQueue } from '../src/workers/queues';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
  testMocks,
} from './setup';

describe('Conversations, Human Handoff, AI Escalation & Sequential Tickets', () => {
  let app: FastifyInstance;
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  let token = '';
  let workspaceId = '';
  let channelId = '';
  let conversationId = '';

  beforeAll(async () => {
    app = await createTestApp();

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Support Lead',
        email: `lead-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Support Org ${suffix}`,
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

    const chRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/channels`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        type: 'WEB_WIDGET',
        provider: 'NATIVE',
        name: 'Widget Chat',
      },
    });
    channelId = chRes.json<{ channel: { id: string } }>().channel.id;
  });

  afterAll(async () => {
    await outboundQueue.drain(true);
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('runs inbound message -> AI auto-reply -> human takeover pause -> handoff -> sequential tickets -> resume AI', async () => {
    // 1. Simulate inbound customer message creating Contact + Conversation + Message
    const contact = await contactsService.upsertFromInbound({
      workspaceId,
      channelType: 'WEB_WIDGET',
      externalId: `visitor_${suffix}`,
      name: 'Sophia Turner',
    });

    const channel = await prisma.channel.findFirstOrThrow({ where: { id: channelId, workspaceId } });
    const conversation = await conversationsService.findOrCreateForInbound({
      workspaceId,
      channelId,
      contactId: contact.id,
      preview: 'What are the fees for the spring course?',
      expectedIdentity: channelIdentity(channel, channelsService.toAdapterContext(channel).config),
    });
    if (!conversation) throw new Error('Expected a conversation for the active handoff test channel');
    conversationId = conversation.id;

    const inboundMsg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId,
        senderType: 'CUSTOMER',
        contentType: 'TEXT',
        body: 'What are the fees for the spring course?',
        deliveryStatus: 'DELIVERED',
      },
    });

    // Configure Groq classifier (no handoff) + chat reply
    testMocks.groqChatCreate
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: 'course_fees',
                requiresHumanHandoff: false,
                confidence: 0.95,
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
            message: {
              content: 'The spring course fee is $299.',
              tool_calls: [],
            },
            finish_reason: 'stop',
          },
        ],
      });

    await agentRunner.runForInboundMessage({
      workspaceId,
      conversationId,
      triggerMessageId: inboundMsg.id,
    });

    const afterAi = await prisma.conversation.findUnique({ where: { id: conversationId } });
    expect(afterAi?.status).toBe('AI_HANDLED');
    expect(afterAi?.aiPaused).toBe(false);

    // 2. Human agent replies -> automatically pauses AI
    const agentReplyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        body: 'Hi Sophia, Sarah here! I can also offer a 10% student discount.',
      },
    });
    expect(agentReplyRes.statusCode).toBe(201);

    const afterHuman = await prisma.conversation.findUnique({ where: { id: conversationId } });
    expect(afterHuman?.aiPaused).toBe(true);

    // 3. Manual handoff -> HUMAN_REQUIRED + SYSTEM message
    const handoffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/handoff`,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: 'Custom enterprise quote requested' },
    });
    expect(handoffRes.statusCode).toBe(200);
    expect(handoffRes.json<{ conversation: { status: string; aiPaused: boolean } }>().conversation.status).toBe('HUMAN_REQUIRED');

    // 4. Create sequential tickets (#1, #2)
    const t1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/tickets`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        conversationId,
        title: 'Quote for Sophia',
        priority: 'HIGH',
      },
    });
    expect(t1Res.statusCode).toBe(201);
    expect(t1Res.json<{ ticket: { ticketNumber: number } }>().ticket.ticketNumber).toBe(1);

    const t2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/tickets`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        conversationId,
        title: 'Follow-up Billing Check',
        priority: 'MEDIUM',
      },
    });
    expect(t2Res.statusCode).toBe(201);
    expect(t2Res.json<{ ticket: { ticketNumber: number } }>().ticket.ticketNumber).toBe(2);

    // 5. Resume AI -> aiPaused = false, status = AI_HANDLED
    const resumeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/resume-ai`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(resumeRes.statusCode).toBe(200);
    const resumed = resumeRes.json<{ conversation: { status: string; aiPaused: boolean } }>().conversation;
    expect(resumed.aiPaused).toBe(false);
    expect(resumed.status).toBe('AI_HANDLED');

    // 6. AI escalation auto-creates Ticket #3 and pauses AI
    const escalationMsg = await prisma.message.create({
      data: {
        workspaceId,
        conversationId,
        senderType: 'CUSTOMER',
        contentType: 'TEXT',
        body: 'Connect me to a human manager immediately!',
        deliveryStatus: 'DELIVERED',
      },
    });

    testMocks.groqChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: 'human_agent_request',
              requiresHumanHandoff: true,
              confidence: 0.4,
              urgency: 'URGENT',
              reason: 'Customer requested a human manager',
            }),
          },
          finish_reason: 'stop',
        },
      ],
    });

    await agentRunner.runForInboundMessage({
      workspaceId,
      conversationId,
      triggerMessageId: escalationMsg.id,
    });

    const finalConv = await prisma.conversation.findUnique({ where: { id: conversationId } });
    expect(finalConv?.status).toBe('HUMAN_REQUIRED');
    expect(finalConv?.aiPaused).toBe(true);

    const tickets = await prisma.ticket.findMany({
      where: { workspaceId },
      orderBy: { ticketNumber: 'asc' },
    });
    expect(tickets.map((t) => t.ticketNumber)).toEqual([1, 2, 3]);
    expect(tickets[2]?.createdByType).toBe('AI');
  });
});
