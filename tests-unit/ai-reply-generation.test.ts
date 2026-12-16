import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ find: vi.fn(), create: vi.fn(), update: vi.fn() }));
vi.mock('../src/config/db', () => ({ prisma: { aiReplyGeneration: { findUnique: m.find, create: m.create, updateMany: m.update } } }));
vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ warn() {} }) }));
import { claimAiReply, checkpointAiReply, failAiReply, GenerationClaimLost, skipAiReply } from '../src/ai/ai-reply-generation';

const scope = { workspaceId: 'w', conversationId: 'c', triggerMessageId: 'm' };
type Row = typeof scope & { status: string; claimId: string; leaseExpiresAt: Date | null; attemptCount: number };
let row: Row | undefined;
const expired = () => new Date(Date.now() - 5_000);
const matches = (value: unknown, predicate: unknown): boolean => {
  if (predicate instanceof Date) return value instanceof Date && +predicate === +value;
  if (predicate && typeof predicate === 'object') {
    if ('in' in predicate) return (predicate.in as string[]).includes(value as string);
    if ('gt' in predicate) return value instanceof Date && predicate.gt instanceof Date && value > predicate.gt;
  }
  return value === predicate;
};
beforeEach(() => {
  vi.resetAllMocks(); row = undefined;
  m.find.mockImplementation(async () => row ? structuredClone(row) : null);
  m.create.mockImplementation(async ({ data }) => {
    if (row) throw new Prisma.PrismaClientKnownRequestError('duplicate', { clientVersion: 'mock', code: 'P2002' });
    row = { ...data }; return row;
  });
  m.update.mockImplementation(async ({ where, data }) => {
    if (!row || !Object.entries(where).every(([k, v]) => k === 'triggerMessage' || matches(row?.[k as keyof Row], v))) return { count: 0 };
    const updated = { ...data };
    if (updated.attemptCount?.increment) updated.attemptCount = row.attemptCount + updated.attemptCount.increment;
    row = { ...row, ...updated }; return { count: 1 };
  });
});

describe('AI generation claim protocol', () => {
  it('gives one owner to two concurrent workers and suppresses a sequential duplicate', async () => {
    const result = await Promise.all([claimAiReply(scope), claimAiReply(scope)]);
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(await claimAiReply(scope)).toBeNull();
    expect(row).toMatchObject({ status: 'PROCESSING', attemptCount: 1 });
  });

  it('reclaims an expired pure generation and fences the old worker before actions', async () => {
    const old = (await claimAiReply(scope))!;
    row!.leaseExpiresAt = expired();
    const next = (await claimAiReply(scope))!;
    expect(next.claimId).not.toBe(old.claimId);
    expect(next.attemptCount).toBe(2);
    await expect(checkpointAiReply(old, true)).rejects.toBeInstanceOf(GenerationClaimLost);
    await checkpointAiReply(next, true);
    expect(row!.status).toBe('EFFECTS_STARTED');
  });

  it('will not replay an expired claim once effects may have started', async () => {
    const old = (await claimAiReply(scope))!;
    await checkpointAiReply(old, true);
    row!.leaseExpiresAt = expired();
    expect(await claimAiReply(scope)).toBeNull();
    expect(row).toMatchObject({ status: 'EFFECTS_UNCERTAIN', leaseExpiresAt: null });
    expect(await claimAiReply(scope)).toBeNull();
    await expect(checkpointAiReply(old, true)).rejects.toBeInstanceOf(GenerationClaimLost);
  });

  it('allows safe failure recovery with a bounded attempt budget', async () => {
    for (let i = 1; i <= 4; i++) {
      const claim = (await claimAiReply(scope))!;
      expect(claim.attemptCount).toBe(i);
      expect(await failAiReply(claim)).toBe(i===4);
      if (i < 4) {
        expect(await claimAiReply(scope)).toBeNull();
        await expect(checkpointAiReply(claim, true)).rejects.toBeInstanceOf(GenerationClaimLost);
        row!.leaseExpiresAt = expired();
      }
    }
    expect(row?.status).toBe('FAILED');expect(await claimAiReply(scope)).toBeNull();
  });

  it('quarantines a failed tool phase and honors non-replayable skipped work', async () => {
    const claim = (await claimAiReply(scope))!;
    await checkpointAiReply(claim,true);
    expect(await failAiReply(claim)).toBe(true);
    expect(row?.status).toBe('EFFECTS_UNCERTAIN');
    row=undefined;
    const skip = (await claimAiReply(scope))!;
    await skipAiReply(skip);
    expect(row).toMatchObject({ status:'SKIPPED', leaseExpiresAt:null });
    expect(await claimAiReply(scope)).toBeNull();
  });

  it('does not let another workspace or conversation reuse a claim', async () => {
    await claimAiReply(scope); row!.leaseExpiresAt = expired();
    expect(await claimAiReply({ ...scope, workspaceId:'other' })).toBeNull();
    expect(await claimAiReply({ ...scope, conversationId:'other' })).toBeNull();
    expect(row).toMatchObject({ workspaceId:'w', conversationId:'c', attemptCount:1 });
  });
});
