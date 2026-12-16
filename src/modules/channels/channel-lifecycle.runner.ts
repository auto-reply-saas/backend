import { randomUUID } from 'node:crypto';
import type { ChannelLifecycle, Prisma } from '@prisma/client';
import type { ValidatedComposioConnection } from '../../adapters/composio.adapter';
import { prisma } from '../../config/db';
import { boundedOperation } from '../../utils/composio-trigger-lease';
import { createLogger } from '../../utils/logger';
import { runChannelLifecycleProvider, type LifecycleProviderResult } from './channel-lifecycle.provider';
import {
  CHANNEL_ATTEMPT_LEASE_MS, CHANNEL_MAX_ATTEMPTS, delayedVerification, isLifecycleDue,
  lifecycleJson, lockLifecycleChannel,
} from './channel-lifecycle.state';

const log = createLogger({ module: 'channel-lifecycle' });
const PROVIDER_DEADLINE_MS = 50_000;
type Claim = ChannelLifecycle & { claimId: string; leaseExpiresAt: Date };

function owns(claim: Claim, now: Date) {
  return { channelId: claim.channelId, workspaceId: claim.workspaceId, operationId: claim.operationId,
    version: claim.version, claimId: claim.claimId, status: 'RUNNING' as const,
    leaseExpiresAt: { gt: now } };
}

function retryAt(now: Date, attempts: number, retryable: boolean): Date | null {
  return retryable && attempts < CHANNEL_MAX_ATTEMPTS
    ? new Date(+now + Math.min(2_000 * 2 ** Math.max(0, attempts - 1), 60_000)) : null;
}

function nextVerification(row: ChannelLifecycle, now: Date): Date | null {
  return row.verifyAfterAt && row.verifyAfterAt > now ? row.verifyAfterAt : null;
}

async function scheduleLatestAfterStale(claim: Claim, externalMayHaveChanged: boolean): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const channel = await lockLifecycleChannel(tx, claim.workspaceId, claim.channelId);
    const latest = await tx.channelLifecycle.findUnique({ where: { channelId: claim.channelId } });
    if (!latest) return;
    const ownsSlot = latest.claimId === claim.claimId;
    if (!ownsSlot && !externalMayHaveChanged) return;
    const now = new Date();
    const scheduleNow = ownsSlot || latest.status !== 'RUNNING';
    const repaired = await tx.channelLifecycle.updateMany({
      where: { channelId: claim.channelId, operationId: latest.operationId, version: latest.version, claimId: latest.claimId },
      data: {
        ...(ownsSlot ? { claimId: null, leaseExpiresAt: null } : {}),
        ...(scheduleNow ? { status: 'QUEUED' as const, nextAttemptAt: now } : {}),
        verifyAfterAt: delayedVerification(now, latest.verifyAfterAt),
      },
    });
    if (repaired.count && scheduleNow) {
      await tx.channel.update({ where: { id: claim.channelId }, data: { isActive: false, metadata: {
        ...lifecycleJson(channel.metadata), triggerStatus: 'PENDING', lifecycleStatus: 'QUEUED',
      } as Prisma.InputJsonValue } });
    }
  });
}

export async function processChannelLifecycle(
  channelId: string,
  options: { expectedOperationId?: string; prevalidated?: ValidatedComposioConnection; providerDeadlineMs?: number } = {},
): Promise<void> {
  const snapshot = await prisma.channelLifecycle.findUnique({ where: { channelId }, include: { channel: true } });
  const now = new Date();
  if (!snapshot || snapshot.channel.provider !== 'COMPOSIO' || snapshot.channel.workspaceId !== snapshot.workspaceId ||
      (options.expectedOperationId && snapshot.operationId !== options.expectedOperationId) || !isLifecycleDue(snapshot, now)) return;
  const claim: Claim = {
    ...snapshot, claimId: randomUUID(), leaseExpiresAt: new Date(+now + CHANNEL_ATTEMPT_LEASE_MS),
    status: 'RUNNING', attemptCount: snapshot.attemptCount + 1, nextAttemptAt: null,
    verifyAfterAt: snapshot.claimId ? delayedVerification(now, snapshot.verifyAfterAt) : nextVerification(snapshot, now),
  };
  const claimed = await prisma.channelLifecycle.updateMany({
    where: { channelId, operationId: snapshot.operationId, version: snapshot.version, claimId: snapshot.claimId,
      leaseExpiresAt: snapshot.leaseExpiresAt, status: snapshot.status, nextAttemptAt: snapshot.nextAttemptAt },
    data: { claimId: claim.claimId, leaseExpiresAt: claim.leaseExpiresAt, verifyAfterAt: claim.verifyAfterAt,
      status: 'RUNNING', attemptCount: claim.attemptCount, nextAttemptAt: null },
  });
  if (!claimed.count) return;

  let externalMayHaveChanged = false;
  const timeout = 'CHANNEL_RECONCILIATION_TIMEOUT';
  let result: LifecycleProviderResult;
  let providerWork: Promise<LifecycleProviderResult> | undefined;
  let deadlineExceeded = false;
  try {
    const account = snapshot.channel.externalAccountId;
    if (!account) {
      result = { readiness: 'FAILED', retryable: false, error: 'No verified external account binding' };
    } else {
      const meta = lifecycleJson(snapshot.channel.metadata);
      const assertCurrent = async () => {
        const latest = await prisma.channelLifecycle.findFirst({ where: owns(claim, new Date()), select: { channelId: true } });
        if (!latest) throw new Error('CHANNEL_LIFECYCLE_SUPERSEDED');
        externalMayHaveChanged = true;
      };
      providerWork = runChannelLifecycleProvider({
        workspaceId: claim.workspaceId, channelType: snapshot.channel.type, connectedAccountId: account,
        toolkit: typeof meta.toolkit === 'string' ? meta.toolkit : undefined, desired: claim.desired, assertCurrent,
        prevalidated: options.expectedOperationId === claim.operationId ? options.prevalidated : undefined,
      });
      result = await boundedOperation(providerWork, options.providerDeadlineMs ?? PROVIDER_DEADLINE_MS, timeout);
    }
  } catch (err) {
    deadlineExceeded = err instanceof Error && err.message === timeout;
    if (deadlineExceeded && providerWork) {
      void providerWork.then(async () => {
        if (externalMayHaveChanged) await scheduleLatestAfterStale(claim, true);
      }).catch(() => undefined);
    }
    result = { readiness: 'FAILED', retryable: true, error: 'Remote channel outcome not confirmed; reconciliation required' };
  }

  const stale = await prisma.$transaction(async (tx) => {
    const channel = await lockLifecycleChannel(tx, claim.workspaceId, channelId);
    const latest = await tx.channelLifecycle.findUnique({ where: { channelId } });
    if (!latest) return;
    const completedAt = new Date();
    if (latest.operationId !== claim.operationId || latest.version !== claim.version ||
        latest.claimId !== claim.claimId || !latest.leaseExpiresAt || latest.leaseExpiresAt <= completedAt) {
      return true;
    }

    const activates = claim.desired === 'ACTIVATE';
    const ready = activates && (result.readiness === 'ACTIVE' || result.readiness === 'UNSUPPORTED');
    const success = ready || (!activates && result.readiness === 'DISABLED');
    const retry = success ? null : retryAt(completedAt, latest.attemptCount, result.retryable);
    const status = success ? result.readiness === 'UNSUPPORTED' ? 'UNSUPPORTED' : 'SUCCEEDED'
      : result.readiness === 'PARTIAL' ? 'PARTIAL' : retry ? 'RETRY' : 'FAILED';
    const verify = deadlineExceeded && externalMayHaveChanged && latest.attemptCount < CHANNEL_MAX_ATTEMPTS
      ? delayedVerification(completedAt, latest.verifyAfterAt) : nextVerification(latest, completedAt);
    const nextAttemptAt = retry && verify ? new Date(Math.min(+retry, +verify)) : retry ?? verify;
    const changed = await tx.channelLifecycle.updateMany({
      where: owns(claim, completedAt),
      data: { status, nextAttemptAt, verifyAfterAt: verify,
        claimId: null, leaseExpiresAt: null, lastError: result.error ?? null },
    });
    if (!changed.count) return true;
    await tx.channel.update({ where: { id: channelId }, data: {
      isActive: ready && !channel.disconnectedAt,
      metadata: {
        ...lifecycleJson(channel.metadata), triggerStatus: result.readiness, triggerError: result.error ?? null,
        triggerSlug: result.triggerSlug ?? null, triggerId: result.triggerId ?? null,
        triggerDisabledCount: result.disabledCount ?? 0, triggerFailedCount: result.failedCount ?? 0,
        lifecycleStatus: status, lifecycleOperationId: claim.operationId, lifecycleVersion: claim.version,
        desiredActive: activates,
      } as Prisma.InputJsonValue,
    } });
    return false;
  });
  if (stale) await scheduleLatestAfterStale(claim, externalMayHaveChanged);
  if (result.error) log.warn({ channelId, operationId: claim.operationId }, 'Remote channel readiness was not confirmed');
}
