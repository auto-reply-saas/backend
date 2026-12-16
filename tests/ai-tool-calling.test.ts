import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adapterRegistry } from '../src/adapters/registry';
import { agentRunner } from '../src/ai/agent.runner';
import { prisma } from '../src/config/db';
import { env } from '../src/config/env';
import { outboundQueue } from '../src/workers/queues';
import { cleanupTestWorkspaces, testMocks } from './setup';

describe('Feature #2: Real AI Agent Tool Calling via Composio Bridge', () => {
  const createdWorkspaceIds: string[] = [];
  const suffix = crypto.randomBytes(4).toString('hex');

  let workspaceAId = '';
  let workspaceBId = '';
  let widgetChannelAId = '';
  let conversationAId = '';

  const prevComposioKey = env.COMPOSIO_API_KEY;

  beforeAll(async () => {
    (env as { COMPOSIO_API_KEY: string }).COMPOSIO_API_KEY = 'ak_test_composio_key';

    const [wsA, wsB] = await Promise.all([
      prisma.workspace.create({
        data: {
          name: `Tool Clinic A ${suffix}`,
          slug: `tool-clinic-a-${suffix}`,
          operationMode: 'AI_MODE',
          aiEnabled: true,
        },
      }),
      prisma.workspace.create({
        data: {
          name: `Tool Bistro B ${suffix}`,
          slug: `tool-bistro-b-${suffix}`,
          operationMode: 'AI_MODE',
          aiEnabled: true,
        },
      }),
    ]);

    workspaceAId = wsA.id;
    workspaceBId = wsB.id;
    createdWorkspaceIds.push(workspaceAId, workspaceBId);

    const [widgetCh, _calCh] = await Promise.all([
      prisma.channel.create({
        data: {
          workspaceId: workspaceAId,
          type: 'WEB_WIDGET',
          provider: 'NATIVE',
          name: 'Website Chat A',
          widgetPublicKey: `wk_tool_${suffix}`,
          isActive: true,
        },
      }),
      prisma.channel.create({
        data: {
          workspaceId: workspaceAId,
          type: 'CUSTOM',
          provider: 'COMPOSIO',
          name: 'Google Calendar',
          externalAccountId: `conn_cal_a_${suffix}`,
          isActive: true,
          metadata: {
            toolkit: 'googlecalendar',
            composioConnectionId: `conn_cal_a_${suffix}`,
          },
        },
      }),
    ]);

    widgetChannelAId = widgetCh.id;

    const contactA = await prisma.contact.create({
      data: {
        workspaceId: workspaceAId,
        channelType: 'WEB_WIDGET',
        externalId: `vis_tool_${suffix}`,
        name: 'Emma Clarke',
      },
    });

    const convA = await prisma.conversation.create({
      data: {
        workspaceId: workspaceAId,
        channelId: widgetChannelAId,
        contactId: contactA.id,
        status: 'OPEN',
        aiPaused: false,
        modeOverride: 'INHERIT',
      },
    });
    conversationAId = convA.id;
  });

  afterAll(async () => {
    (env as { COMPOSIO_API_KEY: string }).COMPOSIO_API_KEY = prevComposioKey;
    await outboundQueue.drain(true);
    await cleanupTestWorkspaces(createdWorkspaceIds);
  });

  it('dynamically loads workspace Composio tools, executes tool call, and persists executedActions metadata', async () => {
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_cal_a_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'googlecalendar' },
    });

    testMocks.composioToolsGetRaw.mockResolvedValueOnce([
      {
        slug: 'GOOGLECALENDAR_CREATE_EVENT',
        name: 'Create Calendar Event',
        description: 'Creates a calendar event for a clinic appointment',
        inputParameters: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            start_datetime: { type: 'string' },
          },
          required: ['summary', 'start_datetime'],
        },
      },
    ]);

    testMocks.composioToolsExecute.mockResolvedValueOnce({
      successful: true,
      data: { eventId: 'evt_987', status: 'confirmed' },
    });

    const inboundMsg = await prisma.message.create({
      data: {
        workspaceId: workspaceAId,
        conversationId: conversationAId,
        senderType: 'CUSTOMER',
        contentType: 'TEXT',
        body: 'Book a dental checkup for Monday at 10 AM',
        deliveryStatus: 'DELIVERED',
      },
    });

    // Step 1: Classifier approves AI handling
    testMocks.groqChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: 'booking_request',
              requiresHumanHandoff: false,
              confidence: 0.95,
              urgency: 'LOW',
            }),
          },
          finish_reason: 'stop',
        },
      ],
    });

    // Step 2: LLM triggers GOOGLECALENDAR_CREATE_EVENT tool call (Groq on step 0)
    testMocks.groqChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: '',
            tool_calls: [
              {
                id: 'tc_cal_1',
                function: {
                  name: 'GOOGLECALENDAR_CREATE_EVENT',
                  arguments: JSON.stringify({
                    summary: 'Dental Checkup - Emma Clarke',
                    start_datetime: '2026-12-21T10:00:00Z',
                  }),
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });

    // Step 3: Follow-up step (requiresComplexTools=true -> OpenAI) produces final confirmation
    testMocks.openAiChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: 'Your dental checkup is booked for Monday at 10:00 AM!',
            tool_calls: [],
          },
          finish_reason: 'stop',
        },
      ],
    });

    await agentRunner.runForInboundMessage({
      workspaceId: workspaceAId,
      conversationId: conversationAId,
      triggerMessageId: inboundMsg.id,
    });

    expect(testMocks.composioToolsGetRaw).toHaveBeenCalledWith({
      toolkits: ['googlecalendar'],
      limit: 20,
    });

    expect(testMocks.composioToolsExecute).toHaveBeenCalledWith(
      'GOOGLECALENDAR_CREATE_EVENT',
      expect.objectContaining({
        userId: workspaceAId,
        connectedAccountId: `conn_cal_a_${suffix}`,
        arguments: {
          summary: 'Dental Checkup - Emma Clarke',
          start_datetime: '2026-12-21T10:00:00Z',
        },
      }),
    );

    const aiReply = await prisma.message.findFirst({
      where: { workspaceId: workspaceAId, conversationId: conversationAId, senderType: 'AI' },
      orderBy: { createdAt: 'desc' },
    });

    expect(aiReply?.body).toBe('Your dental checkup is booked for Monday at 10:00 AM!');
    const meta = aiReply?.metadata as {
      executedActions?: Array<{
        provider: string;
        toolName: string;
        status: string;
      }>;
    };
    expect(meta.executedActions).toHaveLength(1);
    expect(meta.executedActions?.[0]).toEqual(
      expect.objectContaining({
        provider: 'COMPOSIO',
        toolName: 'GOOGLECALENDAR_CREATE_EVENT',
        status: 'SUCCESS',
      }),
    );
  });

  it('enforces cross-tenant isolation so Workspace B cannot execute Workspace A tools', async () => {
    const composioAdapter = adapterRegistry.getComposioAdapter();

    // Workspace B has no connected Google Calendar channel
    const res1 = await composioAdapter.executeWorkspaceTool({
      workspaceId: workspaceBId,
      toolName: 'GOOGLECALENDAR_CREATE_EVENT',
      args: { summary: 'Unauthorized booking' },
      connectionId: `conn_cal_a_${suffix}`,
    });

    expect(res1.success).toBe(false);
    expect(res1.error).toContain('No active Composio integrations');
    expect(testMocks.composioToolsExecute).not.toHaveBeenCalled();

    // Give Workspace B a Slack channel only -> still cannot execute GOOGLECALENDAR_* or use conn_cal_a
    await prisma.channel.create({
      data: {
        workspaceId: workspaceBId,
        type: 'CUSTOM',
        provider: 'COMPOSIO',
        name: 'Slack B',
        externalAccountId: `conn_slack_b_${suffix}`,
        isActive: true,
        metadata: {
          toolkit: 'slack',
          composioConnectionId: `conn_slack_b_${suffix}`,
        },
      },
    });

    const res2 = await composioAdapter.executeWorkspaceTool({
      workspaceId: workspaceBId,
      toolName: 'GOOGLECALENDAR_CREATE_EVENT',
      args: { summary: 'Cross-tenant attempt' },
    });

    expect(res2.success).toBe(false);
    expect(res2.error).toContain('Unauthorized');
    expect(testMocks.composioToolsExecute).not.toHaveBeenCalled();
  });

  it('handles Composio tool execution errors gracefully without crashing and records FAILED status', async () => {
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce({
      id: `conn_cal_a_${suffix}`,
      status: 'ACTIVE',
      userId: workspaceAId,
      toolkit: { slug: 'googlecalendar' },
    });

    testMocks.composioToolsGetRaw.mockResolvedValueOnce([
      {
        slug: 'GOOGLECALENDAR_CREATE_EVENT',
        name: 'Create Calendar Event',
        description: 'Creates a calendar event',
        inputParameters: { type: 'object', properties: {} },
      },
    ]);

    testMocks.composioToolsExecute.mockResolvedValueOnce({
      successful: false,
      error: 'Calendar slot unavailable',
    });

    const inboundMsg = await prisma.message.create({
      data: {
        workspaceId: workspaceAId,
        conversationId: conversationAId,
        senderType: 'CUSTOMER',
        contentType: 'TEXT',
        body: 'Book Tuesday at 3 AM please',
        deliveryStatus: 'DELIVERED',
      },
    });

    testMocks.groqChatCreate
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                intent: 'booking_request',
                requiresHumanHandoff: false,
                confidence: 0.9,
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
              content: '',
              tool_calls: [
                {
                  id: 'tc_fail_1',
                  function: {
                    name: 'GOOGLECALENDAR_CREATE_EVENT',
                    arguments: JSON.stringify({ summary: '3 AM checkup' }),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      });

    testMocks.openAiChatCreate.mockResolvedValueOnce({
      choices: [
        {
          message: {
            content: 'Sorry, that slot is unavailable. Could we try another time?',
            tool_calls: [],
          },
          finish_reason: 'stop',
        },
      ],
    });

    await agentRunner.runForInboundMessage({
      workspaceId: workspaceAId,
      conversationId: conversationAId,
      triggerMessageId: inboundMsg.id,
    });

    const latestAi = await prisma.message.findFirst({
      where: { workspaceId: workspaceAId, conversationId: conversationAId, senderType: 'AI' },
      orderBy: { createdAt: 'desc' },
    });

    expect(latestAi?.body).toContain('slot is unavailable');
    const meta = latestAi?.metadata as {
      executedActions?: Array<{ toolName: string; status: string; summary: string }>;
    };
    expect(meta.executedActions?.[0]).toEqual(
      expect.objectContaining({
        toolName: 'GOOGLECALENDAR_CREATE_EVENT',
        status: 'FAILED',
        summary: 'Calendar slot unavailable',
      }),
    );
  });

  it('rejects tool execution when connectionId belongs to a different toolkit in the same workspace', async () => {
    const gmailChannel = await prisma.channel.create({
      data: {
        workspaceId: workspaceAId,
        type: 'EMAIL',
        provider: 'COMPOSIO',
        name: 'Gmail A',
        externalAccountId: `conn_gmail_a_${suffix}`,
        isActive: true,
        metadata: {
          toolkit: 'gmail',
          composioEntityId: workspaceAId,
          composioConnectionId: `conn_gmail_a_${suffix}`,
        },
      },
    });

    const composioAdapter = adapterRegistry.getAdapter('CUSTOM', 'COMPOSIO') as {
      executeWorkspaceTool: (params: {
        workspaceId: string;
        toolName: string;
        args: Record<string, unknown>;
        connectionId?: string;
      }) => Promise<{ success: boolean; output: unknown; error?: string }>;
    };

    const res = await composioAdapter.executeWorkspaceTool({
      workspaceId: workspaceAId,
      toolName: 'GOOGLECALENDAR_CREATE_EVENT',
      args: { summary: 'Mismatched toolkit test' },
      connectionId: gmailChannel.externalAccountId!,
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain('does not match tool');
  });

  it('fails closed in executeWorkspaceTool when live account ownership cannot be verified', async () => {
    testMocks.composioConnectedAccountsGet.mockResolvedValueOnce(null);

    const composioAdapter = adapterRegistry.getAdapter('CUSTOM', 'COMPOSIO') as {
      executeWorkspaceTool: (params: {
        workspaceId: string;
        toolName: string;
        args: Record<string, unknown>;
        connectionId?: string;
      }) => Promise<{ success: boolean; output: unknown; error?: string }>;
    };

    const res = await composioAdapter.executeWorkspaceTool({
      workspaceId: workspaceAId,
      toolName: 'GOOGLECALENDAR_CREATE_EVENT',
      args: { summary: 'Unverified account test' },
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain('not found or could not be verified');
    expect(testMocks.composioToolsExecute).not.toHaveBeenCalled();
  });
});
