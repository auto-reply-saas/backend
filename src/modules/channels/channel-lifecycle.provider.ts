import type { ChannelLifecycleIntent, ChannelType } from '@prisma/client';
import type { ValidatedComposioConnection } from '../../adapters/composio.adapter';
import { adapterRegistry } from '../../adapters/registry';
import { OutboundProviderError } from '../../adapters/types';
import { BadRequestError, ForbiddenError } from '../../utils/errors';

export interface LifecycleProviderResult {
  readiness: 'ACTIVE' | 'UNSUPPORTED' | 'DISABLED' | 'PARTIAL' | 'FAILED';
  retryable: boolean;
  error?: string | null;
  triggerSlug?: string | null;
  triggerId?: string | null;
  disabledCount?: number;
  failedCount?: number;
}

interface ProviderInput {
  workspaceId: string;
  channelType: ChannelType;
  connectedAccountId: string;
  toolkit?: string;
  desired: ChannelLifecycleIntent;
  assertCurrent: () => Promise<void>;
  prevalidated?: ValidatedComposioConnection;
}

export async function runChannelLifecycleProvider(input: ProviderInput): Promise<LifecycleProviderResult> {
  const activate = input.desired === 'ACTIVATE';
  const adapter = adapterRegistry.getComposioAdapter();
  const prevalidated = input.prevalidated;
  let connection: ValidatedComposioConnection;
  try {
    connection = prevalidated && prevalidated.composioEntityId === input.workspaceId &&
      prevalidated.connectedAccountId === input.connectedAccountId && prevalidated.status === 'ACTIVE' &&
      (!input.toolkit || prevalidated.toolkit === input.toolkit)
      ? prevalidated : await adapter.validateWorkspaceConnection({
        workspaceId: input.workspaceId, connectionId: input.connectedAccountId, expectedChannelType: input.channelType,
        toolkit: input.toolkit, outboundPreflight: true, allowInactive: !activate,
      });
  } catch (err) {
    const rejected = err instanceof ForbiddenError || err instanceof BadRequestError ||
      (err instanceof OutboundProviderError && err.disposition === 'PERMANENT');
    return { readiness: 'FAILED', retryable: !rejected,
      error: rejected ? 'Composio account authorization not confirmed' : 'Composio account validation unavailable' };
  }
  if (connection.connectedAccountId !== input.connectedAccountId || connection.composioEntityId !== input.workspaceId ||
      (activate && connection.status !== 'ACTIVE')) {
    return { readiness: 'FAILED', retryable: false, error: 'Composio account mapping or status no longer valid' };
  }
  // Mark the external phase only after validation, and repeat that fence
  // inside the provider's trigger lease before each mutating request.
  await input.assertCurrent();
  if (activate) {
    const result = await adapter.ensureInboundTrigger({
      workspaceId: input.workspaceId, connectedAccountId: input.connectedAccountId,
      toolkit: connection.toolkit, beforeMutation: input.assertCurrent,
    });
    return { readiness: result.triggerStatus, retryable: result.triggerStatus === 'FAILED',
      error: result.triggerStatus === 'FAILED' ? 'Composio trigger registration not confirmed; reconciliation scheduled' : null,
      triggerId: result.triggerId, triggerSlug: result.triggerSlug };
  }
  const result = await adapter.disableInboundTriggers({
    connectedAccountId: input.connectedAccountId, beforeMutation: input.assertCurrent,
  });
  return { readiness: result.status, retryable: result.status !== 'DISABLED',
    error: result.status === 'PARTIAL' ? 'Some Composio triggers were not confirmed disabled'
      : result.status === 'FAILED' ? 'Composio trigger disable not confirmed' : null,
    disabledCount: result.disabledCount, failedCount: result.failedCount };
}
