import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { agentRunner } from '../src/ai/agent.runner';
import { aiRouter } from '../src/ai/router';
import { prisma } from '../src/config/db';
import { outboundJobId } from '../src/workers/outbound-publication';
import { outboundQueue } from '../src/workers/queues';
import { cleanupTestWorkspaces, createTestApp } from './setup';

describe('durable AI reply idempotency (isolated PostgreSQL and Redis)', () => {
  let app: Awaited<ReturnType<typeof createTestApp>>;
  const workspaces: string[] = [];
  beforeAll(async () => { app = await createTestApp(); });
  afterAll(async () => { await app?.close(); });
  afterEach(async () => {
    vi.restoreAllMocks();
    const replies = await prisma.message.findMany({
      where: { workspaceId: { in: workspaces }, aiReplyToMessageId: { not: null } },
      select: { id: true, outboundAttemptCount: true },
    });
    try {
      for (const reply of replies) await (await outboundQueue.getJob(outboundJobId(reply.id, reply.outboundAttemptCount)))?.remove();
    } finally {
      await cleanupTestWorkspaces(workspaces.splice(0));
    }
  });

  async function fixture() {
    const workspace = await prisma.workspace.create({ data: { slug: 'ai-idem-' + randomUUID(), name: 'AI idempotency fixture' } });
    workspaces.push(workspace.id);
    const channel = await prisma.channel.create({ data: { workspaceId: workspace.id, type: 'WEB_WIDGET', name: 'Test widget' } });
    const contact = await prisma.contact.create({ data: { workspaceId: workspace.id, channelType: 'WEB_WIDGET', externalId: randomUUID() } });
    const makeConversation = () => prisma.conversation.create({ data: { workspaceId: workspace.id, channelId: channel.id, contactId: contact.id } });
    const conversation = await makeConversation();
    const trigger = await prisma.message.create({ data: {
      workspaceId: workspace.id, conversationId: conversation.id, senderType: 'CUSTOMER',
      body: 'Where can I find support?', deliveryStatus: 'DELIVERED',
    } });
    const scope = { workspaceId: workspace.id, conversationId: conversation.id, triggerMessageId: trigger.id };
    const classifier = vi.spyOn(aiRouter, 'classifyIntentAndHandoff').mockResolvedValue({
      intent: 'faq', requiresHumanHandoff: false, confidence: 1, urgency: 'LOW',
    });
    const complete = vi.spyOn(aiRouter, 'complete').mockResolvedValue({
      provider: 'GROQ', model: 'fake-model', content: 'Support is here.', toolCalls: [], finishReason: 'stop',
    });
    const replies = () => prisma.message.findMany({ where: { aiReplyToMessageId: trigger.id } });
    return { scope, classifier, complete, replies, makeConversation };
  }

  it('persists one reply across concurrent and sequential duplicate jobs', async () => {
    const { scope, classifier, complete, replies } = await fixture();
    await Promise.all([agentRunner.runForInboundMessage(scope), agentRunner.runForInboundMessage(scope)]);
    await agentRunner.runForInboundMessage(scope);
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await replies()).toHaveLength(1);
    await expect(prisma.message.create({ data: { workspaceId: scope.workspaceId,
      conversationId: scope.conversationId, aiReplyToMessageId: scope.triggerMessageId, senderType: 'AI', body: 'duplicate' },
    })).rejects.toMatchObject({ code: 'P2002' });
    expect(await prisma.aiReplyGeneration.findUniqueOrThrow({ where: { triggerMessageId: scope.triggerMessageId } }))
      .toMatchObject({ status: 'REPLY_CREATED', attemptCount: 1 });
  });

  it('recovers an expired no-effect claim without another surviving generation owner', async () => {
    const { scope, replies } = await fixture();
    await prisma.aiReplyGeneration.create({ data: {
      ...scope, status: 'PROCESSING', claimId: 'abandoned', leaseExpiresAt: new Date(Date.now() - 1000),
    } });
    await agentRunner.runForInboundMessage(scope);
    expect(await replies()).toHaveLength(1);
    expect(await prisma.aiReplyGeneration.findUniqueOrThrow({ where: { triggerMessageId: scope.triggerMessageId } }))
      .toMatchObject({ status: 'REPLY_CREATED', attemptCount: 2 });
  });

  it('recovers outbound publication after a committed reply without generating again', async () => {
    const { scope, complete, replies } = await fixture();
    await outboundQueue.waitUntilReady();
    const offline = vi.spyOn(outboundQueue, 'add').mockRejectedValueOnce(new Error('simulated publication outage'));
    await agentRunner.runForInboundMessage(scope);
    offline.mockRestore();
    const [reply] = await replies();
    expect(reply?.deliveryStatus).toBe('PENDING');
    const jobId = outboundJobId(reply!.id, reply!.outboundAttemptCount);
    expect(await outboundQueue.getJob(jobId)).toBeUndefined();
    await agentRunner.runForInboundMessage(scope);
    expect((await outboundQueue.getJob(jobId))?.data.messageId).toBe(reply!.id);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await replies()).toHaveLength(1);
  });

  it('rejects mismatched workspace and conversation before model or tool execution', async () => {
    const { scope, classifier, replies, makeConversation } = await fixture();
    const another = await makeConversation();
    await agentRunner.runForInboundMessage({ ...scope, workspaceId: 'not-this-workspace' });
    await agentRunner.runForInboundMessage({ ...scope, conversationId: another.id });
    expect(classifier).not.toHaveBeenCalled();
    expect(await replies()).toHaveLength(0);
    expect(await prisma.aiReplyGeneration.count({ where: { triggerMessageId: scope.triggerMessageId } })).toBe(0);
  });

  it('quarantines an expired effects claim without calling the model or recreating a reply', async () => {
    const { scope, classifier, complete, replies } = await fixture();
    await prisma.aiReplyGeneration.create({ data: {
      ...scope, status: 'EFFECTS_STARTED', claimId: 'after-tool-boundary', leaseExpiresAt: new Date(Date.now() - 1000),
    } });
    await agentRunner.runForInboundMessage(scope);
    await agentRunner.runForInboundMessage(scope);
    expect(classifier).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(await replies()).toHaveLength(0);
    expect(await prisma.aiReplyGeneration.findUniqueOrThrow({ where: { triggerMessageId: scope.triggerMessageId } }))
      .toMatchObject({ status: 'EFFECTS_UNCERTAIN', leaseExpiresAt: null });
  });
});
