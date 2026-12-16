import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adapterRegistry } from '../src/adapters/registry';
import { OutboundProviderError } from '../src/adapters/types';
import { prisma } from '../src/config/db';
import { redis } from '../src/config/redis';
import { processInboundJob } from '../src/workers/inbound.worker';
import { outboundJobId } from '../src/workers/outbound-publication';
import { createOutboundRecoverySweep } from '../src/workers/outbound.recovery';
import { whatsappDeliveryKey } from '../src/workers/outbound-state';
import { processOutboundJob } from '../src/workers/outbound.worker';
import { outboundQueue } from '../src/workers/queues';
import { cleanupTestWorkspaces, createTestApp } from './setup';

describe('outbound recovery on isolated PostgreSQL and Redis', () => {
  let app: Awaited<ReturnType<typeof createTestApp>>;
  const workspaceIds: string[] = [];
  const receiptKeys: string[] = [];
  const cleanupJobs: string[] = [];
  const expired = () => new Date(Date.now() - 60_000);
  beforeAll(async () => { app = await createTestApp(); });
  afterAll(async () => { await app?.close(); });

  async function createWorkspace() {
    const workspace = await prisma.workspace.create({
      data: { name: 'Outbound test', slug: 'outbound-' + randomUUID() },
    });
    workspaceIds.push(workspace.id);
    return workspace.id;
  }

  async function fixture(
    state: Partial<Pick<Prisma.MessageUncheckedCreateInput, 'deliveryStatus' | 'outboundAttemptCount' |
      'outboundClaimId' | 'outboundClaimExpiresAt' | 'outboundSubmitStartedAt' |
      'outboundNextAttemptAt' | 'externalMessageId'>> = {},
    isActive = true, externalAccountId: string | undefined = undefined,
  ) {
    const workspaceId = await createWorkspace();
    const channel = await prisma.channel.create({ data: {
      workspaceId, type: 'WHATSAPP', provider: 'NATIVE', name: 'Synthetic outbound', isActive, externalAccountId,
    } });
    const contact = await prisma.contact.create({ data: {
      workspaceId, channelType: 'WHATSAPP', externalId: randomUUID(), name: 'Test contact',
    } });
    const conversation = await prisma.conversation.create({ data: {
      workspaceId, channelId: channel.id, contactId: contact.id,
    } });
    const message = await prisma.message.create({ data: {
      workspaceId, conversationId: conversation.id, senderType: 'AGENT',
      contentType: 'TEXT', body: 'Synthetic message', deliveryStatus: 'PENDING', ...state,
    } });
    const receiptKey = 'outbound:sent:' + message.id;
    receiptKeys.push(receiptKey);
    const job = { data: { workspaceId, conversationId: conversation.id, messageId: message.id } };
    const read = () => prisma.message.findUniqueOrThrow({ where: { id: message.id } });
    const providerId = 'provider-' + randomUUID();
    const send = vi.spyOn(adapterRegistry.getAdapter('WHATSAPP', 'NATIVE'), 'sendMessage')
      .mockResolvedValue({ accepted: true, delivered: false, externalMessageId: providerId });
    return { job, read, providerId, send, receiptKey };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    const keys = receiptKeys.splice(0);
    try {
      if (keys.length) await redis.del(...keys);
      for (const id of cleanupJobs.splice(0)) await (await outboundQueue.getJob(id))?.remove();
    } finally {
      await cleanupTestWorkspaces(workspaceIds.splice(0));
    }
  });

  it('submits once across concurrent claims and a later repeat job', async () => {
    const { job, read, send, providerId } = await fixture();
    await Promise.all([processOutboundJob(job), processOutboundJob(job), processOutboundJob(job)]);
    await processOutboundJob(job);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({ deliveryStatus: 'SENT', externalMessageId: providerId, outboundAttemptCount: 1 });
  });

  it('does not submit a disabled channel or mismatched workspace', async () => {
    const { job, read, send } = await fixture({}, false);
    const otherWorkspace = await createWorkspace();
    await processOutboundJob({ data: { ...job.data, workspaceId: otherWorkspace } });
    expect(await read()).toMatchObject({ deliveryStatus: 'PENDING', outboundAttemptCount: 0 });
    await processOutboundJob(job);
    expect(send).not.toHaveBeenCalled();
    expect((await read()).deliveryStatus).toBe('CANCELLED');
  });

  it('reclaims an expired current claim when submission did not start', async () => {
    const { job, read, send } = await fixture({
      deliveryStatus: 'DISPATCHING', outboundAttemptCount: 1,
      outboundClaimId: randomUUID(), outboundClaimExpiresAt: expired(),
    });
    await processOutboundJob(job);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({ deliveryStatus: 'SENT', outboundAttemptCount: 2 });
  });

  it.each(['submitted', 'legacy'] as const)('does not replay stale %s claims', async (variant) => {
    const { job, read, send } = await fixture({ deliveryStatus: 'DISPATCHING',
      ...(variant === 'submitted' ? {
        outboundAttemptCount: 1, outboundClaimId: randomUUID(),
        outboundClaimExpiresAt: expired(), outboundSubmitStartedAt: expired(),
      } : {}),
    });
    await processOutboundJob(job);
    await processOutboundJob(job);
    expect(send).not.toHaveBeenCalled();
    expect((await read()).deliveryStatus).toBe('UNCERTAIN');
  });

  it('finalizes a stale submitted claim from exact receipt evidence without retransmitting', async () => {
    const claimId = randomUUID();
    const { job, read, send, providerId, receiptKey } = await fixture({
      deliveryStatus: 'DISPATCHING', outboundAttemptCount: 1,
      outboundClaimId: claimId, outboundClaimExpiresAt: expired(), outboundSubmitStartedAt: expired(),
    });
    await redis.set(receiptKey, JSON.stringify({ version: 1, ...job.data, claimId,
      status: 'SENT', externalMessageId: providerId }), 'EX', 60);
    await processOutboundJob(job);
    expect(send).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ deliveryStatus: 'SENT', externalMessageId: providerId });
  });

  it('retries a proven transient failure only when due', async () => {
    const { job, read, send } = await fixture();
    send.mockRejectedValueOnce(new OutboundProviderError('TRANSIENT','TEST_TRANSIENT'));
    await processOutboundJob(job);
    expect(await read()).toMatchObject({ deliveryStatus:'PENDING', outboundAttemptCount:1,
      outboundFailureCode:'TEST_TRANSIENT', outboundNextAttemptAt:expect.any(Date) });
    await prisma.message.update({where:{id:job.data.messageId},data:{outboundNextAttemptAt:new Date(Date.now()+60_000)}});
    await processOutboundJob(job);
    expect(send).toHaveBeenCalledTimes(1);
    await prisma.message.update({where:{id:job.data.messageId},data:{outboundNextAttemptAt:expired()}});
    await processOutboundJob(job);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await read()).toMatchObject({deliveryStatus:'SENT',outboundAttemptCount:2});
  });

  it.each([['PERMANENT','FAILED'],['UNCERTAIN','UNCERTAIN']] as const)('never blindly replays a %s outcome', async (disposition, deliveryStatus) => {
    const {job, read, send} = await fixture();
    send.mockRejectedValueOnce(new OutboundProviderError(disposition,'TEST_'+disposition));
    await processOutboundJob(job); await processOutboundJob(job);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await read()).toMatchObject({deliveryStatus,outboundAttemptCount:1});
  });

  it('republishes a never-queued pending message, including after recovery restarts', async () => {
    const { job } = await fixture();
    const id = outboundJobId(job.data.messageId, 0);
    cleanupJobs.push(id);
    expect(await outboundQueue.getJob(id)).toBeUndefined();
    await createOutboundRecoverySweep()();
    const first = await outboundQueue.getJob(id);
    expect(first?.data).toEqual(job.data);
    await first?.remove();
    await createOutboundRecoverySweep()();
    expect((await outboundQueue.getJob(id))?.data).toEqual(job.data);
  });

  it('promotes a known WAMID only with trusted delivery evidence, even after disabling the channel', async () => {
    const phoneId='10' + Date.now() + Math.floor(Math.random()*1000);
    const messageId='wamid-' + randomUUID();
    receiptKeys.push(whatsappDeliveryKey(phoneId, messageId));
    const { read, send } = await fixture({ deliveryStatus:'SENT', externalMessageId:messageId }, false, phoneId);
    const rawPayload={entry:[{changes:[{field:'messages',value:{
      metadata:{phone_number_id:phoneId},statuses:[{id:messageId,status:'read'}],
    }}]}]};
    const data={provider:'NATIVE' as const,channelType:'WHATSAPP' as const,externalAccountId:phoneId,rawPayload,receivedAt:new Date().toISOString()};
    await processInboundJob({data});
    expect((await read()).deliveryStatus).toBe('SENT');
    await processInboundJob({data:{...data,authenticatedWhatsAppStatus:true}});
    expect((await read()).deliveryStatus).toBe('DELIVERED');
    expect(send).not.toHaveBeenCalled();
  });
  it('resolves recovered WhatsApp acceptance and delivery evidence in a single job', async () => {
    const claimId = randomUUID();
    const phoneId = '80' + Date.now() + Math.floor(Math.random() * 1000);
    const { job, read, send, providerId, receiptKey } = await fixture({
      deliveryStatus: 'DISPATCHING', outboundAttemptCount: 1, outboundClaimId: claimId,
      outboundClaimExpiresAt: expired(), outboundSubmitStartedAt: expired(),
    }, true, phoneId);
    const deliveryKey = whatsappDeliveryKey(phoneId, providerId);
    receiptKeys.push(deliveryKey);
    await redis.set(receiptKey, JSON.stringify({ version: 1, ...job.data, claimId, status: 'SENT',
      externalMessageId: providerId }), 'EX', 60);
    await redis.set(deliveryKey, '1', 'EX', 60);
    await processOutboundJob(job);
    expect(send).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ deliveryStatus: 'DELIVERED', outboundNextAttemptAt: null });
  });

});
