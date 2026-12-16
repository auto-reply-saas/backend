import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { createLogger } from '../utils/logger';

const log = createLogger({ module: 'ai-reply-generation' });
const LEASE_MS = 120_000;
const HEARTBEAT_MS = 20_000;
const MAX_ATTEMPTS = 4;

export interface AiTriggerScope { triggerMessageId: string; workspaceId: string; conversationId: string }
export interface GenerationClaim extends AiTriggerScope { claimId: string; attemptCount: number }

export const activeGenerationStates = ['PROCESSING', 'EFFECTS_STARTED'] as const;
export class GenerationClaimLost extends Error {
  constructor() { super('AI reply generation claim lost'); }
}

export function ownerWhere(claim: GenerationClaim, now: Date, requireLive = true): Prisma.AiReplyGenerationWhereInput {
  return {
    triggerMessageId: claim.triggerMessageId, workspaceId: claim.workspaceId,
    conversationId: claim.conversationId, claimId: claim.claimId,
    status: { in: [...activeGenerationStates] },
    triggerMessage: { is: {
      id: claim.triggerMessageId, workspaceId: claim.workspaceId,
      conversationId: claim.conversationId, senderType: 'CUSTOMER',
    } },
    ...(requireLive ? { leaseExpiresAt: { gt: now } } : {}),
  };
}

export async function claimAiReply(scope: AiTriggerScope): Promise<GenerationClaim | null> {
  const claimId = randomUUID();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
  let existing = await prisma.aiReplyGeneration.findUnique({ where: { triggerMessageId: scope.triggerMessageId } });
  if (!existing) {
    try {
      await prisma.aiReplyGeneration.create({
        data: { ...scope, claimId, status: 'PROCESSING', leaseExpiresAt, attemptCount: 1 },
      });
      return { ...scope, claimId, attemptCount: 1 };
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      existing = await prisma.aiReplyGeneration.findUnique({ where: { triggerMessageId: scope.triggerMessageId } });
    }
  }
  if (!existing || existing.workspaceId !== scope.workspaceId || existing.conversationId !== scope.conversationId ||
      !existing.leaseExpiresAt || existing.leaseExpiresAt > now) return null;
  const observed = {
    ...scope, claimId: existing.claimId, status: existing.status, leaseExpiresAt: existing.leaseExpiresAt,
  };
  if (existing.status === 'EFFECTS_STARTED') {
    const updated = await prisma.aiReplyGeneration.updateMany({
      where: observed, data: { status: 'EFFECTS_UNCERTAIN', leaseExpiresAt: null },
    });
    if (updated.count) log.warn({ triggerMessageId: scope.triggerMessageId }, 'AI tool outcome uncertain; replay blocked');
    return null;
  }
  if (existing.status !== 'PROCESSING') return null;
  if (existing.attemptCount >= MAX_ATTEMPTS) {
    await prisma.aiReplyGeneration.updateMany({ where: observed, data: { status: 'FAILED', leaseExpiresAt: null } });
    return null;
  }
  const updated = await prisma.aiReplyGeneration.updateMany({
    where: observed, data: { claimId, leaseExpiresAt, attemptCount: { increment: 1 } },
  });
  return updated.count ? { ...scope, claimId, attemptCount: existing.attemptCount + 1 } : null;
}

export async function checkpointAiReply(claim: GenerationClaim, beginEffect = false): Promise<void> {
  const now = new Date();
  const updated = await prisma.aiReplyGeneration.updateMany({
    where: ownerWhere(claim, now),
    data: { leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
      ...(beginEffect ? { status: 'EFFECTS_STARTED' } : {}),
    },
  });
  if (!updated.count) throw new GenerationClaimLost();
}

export function startAiClaimHeartbeat(claim: GenerationClaim): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    pending = checkpointAiReply(claim).catch(() => undefined).finally(() => { pending = undefined; });
  }, HEARTBEAT_MS);
  timer.unref();
  return async () => { clearInterval(timer); await pending; };
}

export async function skipAiReply(claim: GenerationClaim): Promise<void> {
  await prisma.aiReplyGeneration.updateMany({
    where: ownerWhere(claim, new Date()),
    data: { status: 'SKIPPED', leaseExpiresAt: null },
  });
}

export async function failAiReply(claim: GenerationClaim): Promise<boolean> {
  const where = ownerWhere(claim, new Date(), false);
  const risk = await prisma.aiReplyGeneration.updateMany({
    where: { ...where, status: 'EFFECTS_STARTED' },
    data: { status: 'EFFECTS_UNCERTAIN', leaseExpiresAt: null },
  });
  if (risk.count) {
    log.warn({ triggerMessageId: claim.triggerMessageId }, 'AI effects may have occurred; generation will not replay');
    return true;
  }
  const finished = claim.attemptCount >= MAX_ATTEMPTS;
  await prisma.aiReplyGeneration.updateMany({
    where: { ...where, status: 'PROCESSING' },
    data: finished ? { status: 'FAILED', leaseExpiresAt: null }
      : { claimId: randomUUID(), leaseExpiresAt: new Date(Date.now() + 2_000 * 2 ** Math.max(0, claim.attemptCount - 1)) },
  });
  return finished;
}
