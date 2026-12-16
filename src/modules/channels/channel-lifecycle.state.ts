import { randomUUID } from 'node:crypto';
import type { Channel, ChannelLifecycle, ChannelLifecycleIntent, Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { ConflictError, NotFoundError } from '../../utils/errors';

export const CHANNEL_ATTEMPT_LEASE_MS = 120_000;
export const CHANNEL_VERIFY_DELAY_MS = 120_000;
export const CHANNEL_MAX_ATTEMPTS = 6;
export type ChannelLifecycleTx = Pick<typeof prisma, '$queryRaw' | 'channel' | 'conversation' | 'channelLifecycle'>;

export function lifecycleJson(value: Prisma.JsonValue | undefined): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function lockLifecycleChannel(tx: ChannelLifecycleTx, workspaceId: string, channelId: string): Promise<Channel> {
  await tx.$queryRaw`SELECT "id" FROM "Channel" WHERE "id" = ${channelId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  const channel = await tx.channel.findFirst({ where: { id: channelId, workspaceId } });
  if (!channel) throw new NotFoundError('Channel');
  return channel;
}

export function delayedVerification(now: Date, last: Date | null): Date {
  return new Date(Math.max(+now + CHANNEL_VERIFY_DELAY_MS, last ? +last : 0));
}

export function isLifecycleDue(row: Pick<ChannelLifecycle, 'status' | 'leaseExpiresAt' | 'nextAttemptAt'>, now: Date): boolean {
  if (row.leaseExpiresAt && row.leaseExpiresAt > now) return false;
  return row.status === 'RUNNING' ? Boolean(row.leaseExpiresAt)
    : Boolean(row.nextAttemptAt && row.nextAttemptAt <= now);
}

export function coalesceLifecycleIntent(
  row: Pick<ChannelLifecycle, 'desired' | 'status' | 'nextAttemptAt' | 'attemptCount' | 'leaseExpiresAt'> | null, desired: ChannelLifecycleIntent,
): boolean {
  return !!row && row.desired === desired && (
    row.attemptCount < CHANNEL_MAX_ATTEMPTS || (row.status === 'RUNNING' && !!row.leaseExpiresAt && row.leaseExpiresAt > new Date())
  ) && (
    row.status === 'QUEUED' || row.status === 'RUNNING' ||
    ((row.status === 'RETRY' || row.status === 'PARTIAL') && row.nextAttemptAt !== null)
  );
}

export async function readChannelIntentTime(): Promise<Date> {
  const rows = await prisma.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp() AS at`;
  if (!rows[0]) throw new Error('Cannot order channel lifecycle requests');
  return rows[0].at;
}

// Caller holds the channel row lock (or just created it) and controls the short transaction.
export async function stageChannelLifecycle(
  tx: ChannelLifecycleTx, channel: Channel, desired: ChannelLifecycleIntent, requestedAt: Date,
): Promise<ChannelLifecycle> {
  const existing = await tx.channelLifecycle.findUnique({ where: { channelId: channel.id } });
  if (existing && existing.requestedAt > requestedAt) {
    throw new ConflictError('A newer channel lifecycle request already committed');
  }
  if (existing && coalesceLifecycleIntent(existing, desired)) {
    // Remember the last authorized request even when it reused the same operation.
    if (existing.requestedAt < requestedAt) return tx.channelLifecycle.update({
      where: { channelId: channel.id }, data: { requestedAt },
    });
    return existing;
  }
  if (desired === 'DISCONNECT' && existing?.desired === desired && existing.status === 'SUCCEEDED') {
    return tx.channelLifecycle.update({ where: { channelId: channel.id }, data: { requestedAt } });
  }
  const now = new Date();
  const operationId = randomUUID();
  const next = await tx.channelLifecycle.upsert({
    where: { channelId: channel.id },
    create: {
      channelId: channel.id, workspaceId: channel.workspaceId, operationId, desired, requestedAt, nextAttemptAt: now,
    },
    // Keep the prior owner slot until it completes or expires. Its result
    // cannot commit into the new operation because its version is fenced.
    update: {
      version: { increment: 1 }, operationId, desired, requestedAt, status: 'QUEUED', attemptCount: 0,
      nextAttemptAt: now, lastError: null,
      verifyAfterAt: existing?.claimId ? delayedVerification(now, existing.verifyAfterAt) : existing?.verifyAfterAt,
    },
  });
  await tx.channel.update({ where: { id: channel.id }, data: {
    isActive: false,
    disconnectedAt: desired === 'DISCONNECT' ? (channel.disconnectedAt ?? now)
      : desired === 'ACTIVATE' ? null : channel.disconnectedAt,
    metadata: {
      ...lifecycleJson(channel.metadata), triggerStatus: 'PENDING', triggerError: null,
      lifecycleStatus: next.status, lifecycleOperationId: next.operationId,
      lifecycleVersion: next.version, desiredActive: desired === 'ACTIVATE',
    } as Prisma.InputJsonValue,
  } });
  return next;
}
