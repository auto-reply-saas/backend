import type { Prisma, TicketPriority } from '@prisma/client';
import { adapterRegistry } from '../adapters/registry';
import { prisma } from '../config/db';
import {
  getEffectiveConversationMode,
  isConversationAiActive,
} from '../modules/conversations/conversation-mode';
import { conversationsService } from '../modules/conversations/conversations.service';
import { ticketsService } from '../modules/tickets/tickets.service';
import { emitToConversation, emitToWorkspace } from '../realtime/dashboard.gateway';
import { createLogger } from '../utils/logger';
import { announceCommittedOutbound, publishOutboundMessage } from '../workers/outbound-publication';
import type { AiChatMessage, AiToolDefinition } from './providers/groq.provider';
import { ragService } from './rag.service';
import { aiRouter } from './router';

const log = createLogger({ module: 'agent-runner' });

export interface ExecutedActionRecord {
  provider: 'COMPOSIO' | 'SYSTEM';
  toolName: string;
  status: 'SUCCESS' | 'FAILED';
  summary: string;
  executedAt: string;
}

const SYSTEM_TOOLS: AiToolDefinition[] = [
  {
    name: 'escalate_to_human',
    description:
      'Escalate the conversation to a human support agent and pause AI auto-replies when the user requests a human, is frustrated, or requires manual action.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Clear reason why human takeover is required',
        },
        handoffMessage: {
          type: 'string',
          description: 'Polite message informing the customer a human agent is taking over',
        },
      },
      required: ['reason', 'handoffMessage'],
    },
  },
  {
    name: 'create_support_ticket',
    description:
      'Create a structured support ticket for follow-up quotes, complaints, bookings, or complex issues.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short summary title for the ticket' },
        description: { type: 'string', description: 'Detailed context from customer' },
        priority: {
          type: 'string',
          enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'],
        },
      },
      required: ['title', 'priority'],
    },
  },
];

export class AgentRunner {
  public async runForInboundMessage(params: {
    workspaceId: string;
    conversationId: string;
    triggerMessageId: string;
  }): Promise<void> {
    const [workspace, conversation, triggerMessage] = await Promise.all([
      prisma.workspace.findUnique({ where: { id: params.workspaceId } }),
      prisma.conversation.findFirst({
        where: { id: params.conversationId, workspaceId: params.workspaceId },
        include: { channel: true, contact: true },
      }),
      prisma.message.findFirst({
        where: { id: params.triggerMessageId, workspaceId: params.workspaceId },
      }),
    ]);

    if (!workspace || !conversation || !triggerMessage) {
      log.warn(params, 'Skipping AI reply: missing workspace, conversation, or message');
      return;
    }

    if (!isConversationAiActive(workspace, conversation)) {
      log.debug(
        {
          conversationId: conversation.id,
          operationMode: workspace.operationMode,
          modeOverride: conversation.modeOverride,
          aiPaused: conversation.aiPaused,
        },
        'Skipping AI reply because effective mode is NORMAL',
      );
      return;
    }

    const recentMessages = await prisma.message.findMany({
      where: {
        workspaceId: workspace.id,
        conversationId: conversation.id,
      },
      orderBy: { createdAt: 'desc' },
      take: 14,
    });

    const chronological = recentMessages.reverse();
    const customerQuery =
      triggerMessage.transcript?.trim() || triggerMessage.body.trim();

    const historyText = chronological
      .slice(-6)
      .map((m) => `${m.senderType}: ${m.transcript ?? m.body}`)
      .join('\n');

    // 1. Fast intent & handoff classification via Groq (with OpenAI fallback)
    const classification = await aiRouter.classifyIntentAndHandoff({
      aiMode: workspace.aiMode,
      latestMessage: customerQuery,
      recentHistory: historyText,
    });

    if (
      classification.requiresHumanHandoff ||
      classification.confidence < workspace.handoffThreshold
    ) {
      const [latestWs, latestConv] = await Promise.all([
        prisma.workspace.findUnique({
          where: { id: workspace.id },
          select: { operationMode: true, aiEnabled: true },
        }),
        prisma.conversation.findFirst({
          where: { id: conversation.id, workspaceId: workspace.id },
          select: { modeOverride: true, aiPaused: true },
        }),
      ]);
      if (!latestWs || !latestConv || !isConversationAiActive(latestWs, latestConv)) {
        log.warn(
          { workspaceId: workspace.id, conversationId: conversation.id },
          'Aborted AI triage handoff: switched to NORMAL_MODE during classification',
        );
        return;
      }

      const reason =
        classification.reason ??
        `Intent "${classification.intent}" flagged for human review (confidence ${classification.confidence.toFixed(2)})`;

      await conversationsService.handoffToHuman(workspace.id, conversation.id, {
        reason,
      });

      const ticket = await ticketsService.create(
        workspace.id,
        {
          conversationId: conversation.id,
          title: `Human Review: ${classification.intent.replace(/_/g, ' ')}`,
          description: `Customer message: ${customerQuery}\n\nAI triage reason: ${reason}`,
          priority: classification.urgency,
          tags: [classification.intent, 'ai-handoff'],
        },
        'AI',
      );

      const ackBody =
        'Thank you for reaching out. I am connecting you with a member of our team who will assist you shortly.';
      await this.persistAndEnqueueAiReply({
        workspaceId: workspace.id,
        conversationId: conversation.id,
        body: ackBody,
        modelUsed: 'triage-handoff',
        keepHumanRequired: true,
        executedActions: [
          {
            provider: 'SYSTEM',
            toolName: 'escalate_to_human',
            status: 'SUCCESS',
            summary: `Created Ticket #${ticket.ticketNumber}: ${reason}`,
            executedAt: new Date().toISOString(),
          },
        ],
      });
      return;
    }

    // 2. Semantic RAG retrieval + dynamic Composio workspace tools
    const composioAdapter = adapterRegistry.getComposioAdapter();
    const [ragChunks, dynamicComposioTools] = await Promise.all([
      ragService.retrieveContext(workspace.id, customerQuery, 5).catch((err) => {
        log.warn({ err }, 'RAG retrieval failed; proceeding without KB context');
        return [];
      }),
      composioAdapter.getWorkspaceAgentTools(workspace.id),
    ]);

    const combinedTools: AiToolDefinition[] = [
      ...SYSTEM_TOOLS,
      ...dynamicComposioTools,
    ];

    const kbContext =
      ragChunks.length > 0
        ? ragChunks
            .map(
              (c, idx) =>
                `[Source ${idx + 1}: ${c.documentTitle}]\n${c.content}`,
            )
            .join('\n\n')
        : 'No specific knowledge base documents matched this query.';

    const systemPrompt = [
      `You are the 24/7 AI customer support agent for "${workspace.name}"${workspace.businessType ? ` (${workspace.businessType})` : ''}.`,
      workspace.aiSystemPrompt
        ? `Business instructions:\n${workspace.aiSystemPrompt}`
        : 'Be concise, helpful, accurate, and polite.',
      `Customer info: Name=${conversation.contact.name ?? 'Unknown'}, Channel=${conversation.channel.type}.`,
      `Knowledge Base Context:\n${kbContext}`,
      'Rules:',
      '- Answer strictly based on verified Knowledge Base Context, conversation history, and live tool outputs. Never invent prices, policies, or bookings.',
      '- When connected app tools are available (e.g., calendar, email, CRM, e-commerce), use them to fulfill the customer request and confirm the real result.',
      '- If the user asks for a human or if you do not have enough information to answer accurately, call `escalate_to_human`.',
      '- If a formal quote, follow-up, or complaint needs tracking, call `create_support_ticket`.',
    ].join('\n\n');

    const chatMessages: AiChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...chronological.map((m): AiChatMessage => {
        const text = m.transcript ? `${m.body} [Transcript: ${m.transcript}]` : m.body;
        if (m.senderType === 'CUSTOMER') {
          return { role: 'user', content: text };
        }
        return { role: 'assistant', content: text };
      }),
    ];

    // 3. Multi-step tool-calling loop (max 3 rounds)
    let replyText = '';
    let modelUsed = '';
    let escalatedToHuman = false;
    const executedActions: ExecutedActionRecord[] = [];
    const MAX_TOOL_ROUNDS = 3;

    for (let step = 0; step < MAX_TOOL_ROUNDS; step += 1) {
      const response = await aiRouter.complete({
        aiMode: workspace.aiMode,
        requiresComplexTools: step > 0,
        messages: chatMessages,
        tools: combinedTools,
        temperature: workspace.aiTemperature,
      });

      modelUsed = `${response.provider}:${response.model}`;

      if (response.toolCalls.length === 0) {
        replyText = response.content.trim();
        break;
      }

      chatMessages.push({
        role: 'assistant',
        content: response.content || null,
        toolCalls: response.toolCalls,
      });

      for (const toolCall of response.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(toolCall.arguments) as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }

        let toolResultPayload: Record<string, unknown> = { ok: true };
        const executedAt = new Date().toISOString();

        if (toolCall.name === 'escalate_to_human') {
          const reason =
            typeof parsedArgs.reason === 'string'
              ? parsedArgs.reason
              : 'AI escalated conversation to human agent';
          const handoffMsg =
            typeof parsedArgs.handoffMessage === 'string'
              ? parsedArgs.handoffMessage
              : 'Let me transfer you to a human specialist who can help right away.';

          await conversationsService.handoffToHuman(workspace.id, conversation.id, {
            reason,
          });
          escalatedToHuman = true;
          replyText = handoffMsg;
          toolResultPayload = { escalated: true, reason };
          executedActions.push({
            provider: 'SYSTEM',
            toolName: 'escalate_to_human',
            status: 'SUCCESS',
            summary: reason,
            executedAt,
          });
        } else if (toolCall.name === 'create_support_ticket') {
          const title =
            typeof parsedArgs.title === 'string'
              ? parsedArgs.title
              : 'Customer Support Request';
          const description =
            typeof parsedArgs.description === 'string'
              ? parsedArgs.description
              : customerQuery;
          const rawPriority =
            typeof parsedArgs.priority === 'string' ? parsedArgs.priority : 'MEDIUM';
          const priority: TicketPriority =
            rawPriority === 'LOW' ||
            rawPriority === 'MEDIUM' ||
            rawPriority === 'HIGH' ||
            rawPriority === 'URGENT'
              ? rawPriority
              : 'MEDIUM';

          const ticket = await ticketsService.create(
            workspace.id,
            {
              conversationId: conversation.id,
              title,
              description,
              priority,
              tags: ['ai-created'],
            },
            'AI',
          );
          toolResultPayload = { ticketId: ticket.id, ticketNumber: ticket.ticketNumber };
          executedActions.push({
            provider: 'SYSTEM',
            toolName: 'create_support_ticket',
            status: 'SUCCESS',
            summary: `Created Ticket #${ticket.ticketNumber}: ${title}`,
            executedAt,
          });
        } else {
          const execRes = await composioAdapter.executeWorkspaceTool({
            workspaceId: workspace.id,
            toolName: toolCall.name,
            args: parsedArgs,
          });

          toolResultPayload = execRes as unknown as Record<string, unknown>;
          executedActions.push({
            provider: 'COMPOSIO',
            toolName: toolCall.name,
            status: execRes.success ? 'SUCCESS' : 'FAILED',
            summary: execRes.success
              ? `Executed ${toolCall.name}`
              : execRes.error ?? `Failed executing ${toolCall.name}`,
            executedAt,
          });
        }

        chatMessages.push({
          role: 'tool',
          toolCallId: toolCall.id,
          content: JSON.stringify(toolResultPayload),
        });
      }

      if (escalatedToHuman) {
        break;
      }
    }

    // If all tool rounds produced tool calls without a final text message, ask LLM to summarize
    if (!replyText && !escalatedToHuman) {
      const finalResponse = await aiRouter.complete({
        aiMode: workspace.aiMode,
        requiresComplexTools: false,
        messages: chatMessages,
        temperature: workspace.aiTemperature,
      });
      modelUsed = `${finalResponse.provider}:${finalResponse.model}`;
      replyText = finalResponse.content.trim();
    }

    if (!replyText) {
      replyText =
        'Thank you for your message. A team member will follow up with you shortly.';
    }

    await this.persistAndEnqueueAiReply({
      workspaceId: workspace.id,
      conversationId: conversation.id,
      body: replyText,
      modelUsed: modelUsed || 'ai-router',
      keepHumanRequired: escalatedToHuman,
      executedActions,
    });
  }

  private async persistAndEnqueueAiReply(params: {
    workspaceId: string;
    conversationId: string;
    body: string;
    modelUsed: string;
    keepHumanRequired: boolean;
    executedActions?: ExecutedActionRecord[];
  }): Promise<void> {
    // Race-condition safety guard: verify mode right before saving/sending AI reply
    if (!params.keepHumanRequired) {
      const [latestWorkspace, latestConversation] = await Promise.all([
        prisma.workspace.findUnique({
          where: { id: params.workspaceId },
          select: { operationMode: true, aiEnabled: true },
        }),
        prisma.conversation.findFirst({
          where: { id: params.conversationId, workspaceId: params.workspaceId },
          select: { modeOverride: true, aiPaused: true },
        }),
      ]);

      if (
        !latestWorkspace ||
        !latestConversation ||
        !isConversationAiActive(latestWorkspace, latestConversation)
      ) {
        log.warn(
          {
            workspaceId: params.workspaceId,
            conversationId: params.conversationId,
          },
          'Aborted AI reply before outbound enqueue: workspace or conversation switched to NORMAL_MODE during generation',
        );
        return;
      }
    }

    const metadata: Prisma.InputJsonValue =
      params.executedActions && params.executedActions.length > 0
        ? ({ executedActions: params.executedActions } as unknown as Prisma.InputJsonValue)
        : {};

    const now = new Date();
    const [message, conversation] = await prisma.$transaction([
      prisma.message.create({
        data: {
          workspaceId: params.workspaceId,
          conversationId: params.conversationId,
          senderType: 'AI',
          contentType: 'TEXT',
          body: params.body,
          aiModelUsed: params.modelUsed,
          deliveryStatus: 'PENDING',
          metadata,
          createdAt: now,
        },
      }),
      prisma.conversation.update({
        where: { id: params.conversationId },
        data: {
          status: params.keepHumanRequired ? 'HUMAN_REQUIRED' : 'AI_HANDLED',
          lastMessageAt: now,
          lastMessagePreview: params.body.slice(0, 200),
        },
      }),
    ]);
    const result = { message, conversation };

    await publishOutboundMessage('dispatch-ai-message', {
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      messageId: result.message.id,
    }, message.outboundAttemptCount);

    await announceCommittedOutbound(message.id, async () => {
      const workspace = await prisma.workspace.findUnique({
        where: { id: params.workspaceId },
        select: { operationMode: true, aiEnabled: true },
      });

      const enrichedConversation = workspace
        ? {
            ...result.conversation,
            effectiveMode: getEffectiveConversationMode(workspace, result.conversation),
          }
        : result.conversation;

      await Promise.all([
        emitToConversation(params.workspaceId, params.conversationId, 'message:new', {
          message: result.message,
        }),
        emitToWorkspace(params.workspaceId, 'conversation:updated', {
          conversation: enrichedConversation,
        }),
      ]);
    });
  }
}

export const agentRunner = new AgentRunner();
