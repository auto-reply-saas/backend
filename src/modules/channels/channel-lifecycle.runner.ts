import { randomUUID } from 'node:crypto';
import type { Channel, ChannelLifecycle, Prisma } from '@prisma/client';
import type { ValidatedComposioConnection } from '../../adapters/composio.adapter';
import { prisma } from '../../config/db';
import { boundedOperation } from '../../utils/composio-trigger-lease';
import { createLogger } from '../../utils/logger';
import { runChannelLifecycleProvider, type LifecycleProviderResult } from './channel-lifecycle.provider';
import {
  CHANNEL_ATTEMPT_LEASE_MS, CHANNEL_MAX_ATTEMPTS, delayedVerification, isLifecycleDue,
  lifecycleJson, lockLifecycleChannel, type ChannelLifecycleTx,
} from './channel-lifecycle.state';

const log = createLogger({ module: 'channel-lifecycle' });
const PROVIDER_DEADLINE_MS = 50_000;
const EXHAUSTED = 'Channel lifecycle attempt limit reached; remote outcome not confirmed';
const CONFLICTED = 'An older provider operation may have changed remote state; a new request is required';
type Claim = ChannelLifecycle & { claimId: string; leaseExpiresAt: Date };

function fence(row: ChannelLifecycle) {
  return { channelId: row.channelId, workspaceId: row.workspaceId, operationId: row.operationId,
    version: row.version, claimId: row.claimId, status: row.status, attemptCount: row.attemptCount,
    leaseExpiresAt: row.leaseExpiresAt, nextAttemptAt: row.nextAttemptAt, verifyAfterAt: row.verifyAfterAt };
}

function owns(claim: Claim, now: Date) {
  return { channelId: claim.channelId, workspaceId: claim.workspaceId, operationId: claim.operationId,
    version: claim.version, claimId: claim.claimId, status: 'RUNNING' as const,
    attemptCount: claim.attemptCount, leaseExpiresAt: { gt: now } };
}

function activates(row: ChannelLifecycle) { return row.desired === 'ACTIVATE'; }

function confirmed(row: ChannelLifecycle, result: LifecycleProviderResult) {
  return activates(row) ? result.readiness === 'ACTIVE' || result.readiness === 'UNSUPPORTED'
    : result.readiness === 'DISABLED';
}

function retryAt(now: Date, attempts: number, retryable: boolean): Date | null {
  return retryable && attempts < CHANNEL_MAX_ATTEMPTS
    ? new Date(+now + Math.min(2_000 * 2 ** Math.max(0, attempts - 1), 60_000)) : null;
}

function nextVerification(row: ChannelLifecycle, now: Date): Date | null {
  return row.verifyAfterAt && row.verifyAfterAt > now ? row.verifyAfterAt : null;
}

// The channel row lock serializes metadata writes with new authorized intents.
// The lifecycle CAS also fences claims acquired without that lock.
async function recordResult(
  tx: ChannelLifecycleTx, channel: Channel, row: ChannelLifecycle,
  result: LifecycleProviderResult, now: Date, scheduleVerification = false,
) {
  const success = confirmed(row, result);
  const exhausted = row.attemptCount >= CHANNEL_MAX_ATTEMPTS;
  const retry = success ? null : retryAt(now, row.attemptCount, result.retryable);
  const status = success ? result.readiness === 'UNSUPPORTED' ? 'UNSUPPORTED' : 'SUCCEEDED'
    : result.readiness === 'PARTIAL' ? 'PARTIAL' : retry ? 'RETRY' : 'FAILED';
  const verify = exhausted ? null : scheduleVerification
    ? delayedVerification(now, row.verifyAfterAt) : nextVerification(row, now);
  const nextAttemptAt = retry && verify ? new Date(Math.min(+retry, +verify)) : retry ?? verify;
  const error = result.error ?? null;
  const changed = await tx.channelLifecycle.updateMany({
    where: fence(row),
    data: { status, nextAttemptAt, verifyAfterAt: verify,
      claimId: null, leaseExpiresAt: null, lastError: error },
  });
  if (!changed.count) return false;
  await tx.channel.update({ where: { id: row.channelId }, data: {
    isActive: success && activates(row) && !channel.disconnectedAt,
    metadata: {
      ...lifecycleJson(channel.metadata), triggerStatus: result.readiness, triggerError: error,
      triggerSlug: result.triggerSlug ?? null, triggerId: result.triggerId ?? null,
      triggerDisabledCount: result.disabledCount ?? 0, triggerFailedCount: result.failedCount ?? 0,
      lifecycleStatus: status, lifecycleOperationId: row.operationId, lifecycleVersion: row.version,
      desiredActive: activates(row),
    } as Prisma.InputJsonValue,
  } });
  return true;
}

async function scheduleLatestAfterStale(
  claim: Claim, externalMayHaveChanged: boolean, evidence?: LifecycleProviderResult,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const channel = await lockLifecycleChannel(tx, claim.workspaceId, claim.channelId);
    const latest = await tx.channelLifecycle.findUnique({ where: { channelId: claim.channelId } });
    if (!latest) return;
    const ownsSlot = latest.claimId === claim.claimId;
    const sameOperation = latest.operationId === claim.operationId && latest.version === claim.version;
    const sameAttempt = sameOperation && latest.attemptCount === claim.attemptCount;
    const exhausted = latest.attemptCount >= CHANNEL_MAX_ATTEMPTS;
    const now = new Date();

    // A late confirmed response is evidence, not a new provider attempt.
    // It may only settle the exact operation/attempt that produced it.
    if (sameAttempt && (ownsSlot || !latest.claimId) && evidence && confirmed(latest, evidence) &&
        latest.lastError !== CONFLICTED && latest.status !== 'SUCCEEDED' && latest.status !== 'UNSUPPORTED') {
      await recordResult(tx, channel, latest, evidence, now);
      return;
    }
    if (!ownsSlot && !externalMayHaveChanged) return;
    if (exhausted) {
      const contradictory = !sameOperation && externalMayHaveChanged && activates(latest) !== activates(claim);
      if (!contradictory) return;
      // A stale opposite mutation cannot activate the channel or reopen the
      // budget. If the last owner is still running, let it release its slot
      // but do not accept its potentially raced readiness confirmation.
      if (latest.status === 'RUNNING' && !ownsSlot) {
        await tx.channelLifecycle.updateMany({ where: fence(latest), data: { lastError: CONFLICTED } });
      } else {
        await recordResult(tx, channel, latest, {
          readiness: 'FAILED', retryable: false, error: CONFLICTED,
        }, now);
      }
      return;
    }

    const scheduleNow = ownsSlot || latest.status !== 'RUNNING';
    const repaired = await tx.channelLifecycle.updateMany({
      where: fence(latest),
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
  if (snapshot.attemptCount >= CHANNEL_MAX_ATTEMPTS) {
    await prisma.$transaction(async (tx) => {
      const channel = await lockLifecycleChannel(tx, snapshot.workspaceId, channelId);
      const latest = await tx.channelLifecycle.findUnique({ where: { channelId } });
      const at = new Date();
      if (!latest || latest.operationId !== snapshot.operationId || latest.version !== snapshot.version ||
          latest.attemptCount < CHANNEL_MAX_ATTEMPTS || !isLifecycleDue(latest, at)) return;
      // Preserve already confirmed terminal evidence from pre-fix schedules.
      if (latest.status === 'SUCCEEDED' || latest.status === 'UNSUPPORTED') {
        await tx.channelLifecycle.updateMany({ where: fence(latest), data: { nextAttemptAt: null, verifyAfterAt: null } });
        return;
      }
      await recordResult(tx, channel, latest, {
        readiness: latest.status === 'PARTIAL' ? 'PARTIAL' : 'FAILED',
        retryable: false, error: latest.lastError ?? EXHAUSTED,
        ...(latest.status === 'PARTIAL' ? {
          disabledCount: Number(lifecycleJson(channel.metadata).triggerDisabledCount ?? 0),
          failedCount: Number(lifecycleJson(channel.metadata).triggerFailedCount ?? 0),
        } : {}),
      }, at);
    });
    return;
  }

  const claim: Claim = {
    ...snapshot, claimId: randomUUID(), leaseExpiresAt: new Date(+now + CHANNEL_ATTEMPT_LEASE_MS),
    status: 'RUNNING', attemptCount: snapshot.attemptCount + 1, nextAttemptAt: null,
    verifyAfterAt: snapshot.claimId ? delayedVerification(now, snapshot.verifyAfterAt) : nextVerification(snapshot, now),
  };
  const claimed = await prisma.channelLifecycle.updateMany({
    // The exact count is part of the atomic fence, so the checked budget
    // cannot be bypassed by another claimant even if the job was duplicated.
    where: fence(snapshot),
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
        if (!latest || deadlineExceeded) throw new Error('CHANNEL_LIFECYCLE_SUPERSEDED');
      };
      const beforeMutation = async () => {
        await assertCurrent();
        if (deadlineExceeded) throw new Error('CHANNEL_LIFECYCLE_SUPERSEDED');
        externalMayHaveChanged = true;
      };
      providerWork = runChannelLifecycleProvider({
        workspaceId: claim.workspaceId, channelType: snapshot.channel.type, connectedAccountId: account,
        toolkit: typeof meta.toolkit === 'string' ? meta.toolkit : undefined, desired: claim.desired,
        assertCurrent, beforeMutation, prevalidated: options.expectedOperationId === claim.operationId ? options.prevalidated : undefined,
      });
      result = await boundedOperation(providerWork, options.providerDeadlineMs ?? PROVIDER_DEADLINE_MS, timeout);
    }
  } catch (err) {
    deadlineExceeded = err instanceof Error && err.message === timeout;
    result = { readiness: 'FAILED', retryable: true, error: 'Remote channel outcome not confirmed; reconciliation required' };
  }

  try {
    const stale = await prisma.$transaction(async (tx) => {
      const channel = await lockLifecycleChannel(tx, claim.workspaceId, channelId);
      const latest = await tx.channelLifecycle.findUnique({ where: { channelId } });
      if (!latest) return false;
      const completedAt = new Date();
      if (latest.operationId !== claim.operationId || latest.version !== claim.version ||
          latest.claimId !== claim.claimId || latest.status !== 'RUNNING' ||
          !latest.leaseExpiresAt || latest.leaseExpiresAt <= completedAt) return true;
      const outcome: LifecycleProviderResult = latest.lastError === CONFLICTED
        ? { readiness: 'FAILED', retryable: false, error: CONFLICTED } : result;
      return !(await recordResult(tx, channel, latest, outcome, completedAt, deadlineExceeded && externalMayHaveChanged));
    });
    if (stale) await scheduleLatestAfterStale(claim, externalMayHaveChanged, deadlineExceeded ? undefined : result);
  } finally {
    if (deadlineExceeded && providerWork) {
      // Observe after the timeout transition commits so late evidence cannot
      // race that write. A rejection supplies no positive readiness evidence.
      void providerWork.then(
        evidence => scheduleLatestAfterStale(claim, externalMayHaveChanged, evidence),
        () => externalMayHaveChanged ? scheduleLatestAfterStale(claim, true) : undefined,
      ).catch(() => log.warn({ channelId, operationId: claim.operationId }, 'Late channel evidence could not be recorded'));
    }
  }
  if (result.error) log.warn({ channelId, operationId: claim.operationId }, 'Remote channel readiness was not confirmed');
}
