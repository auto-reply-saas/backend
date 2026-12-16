import { Prisma, type Channel, type ChannelLifecycle, type ChannelType } from '@prisma/client';
import type { ValidatedComposioConnection } from '../../adapters/composio.adapter';
import { adapterRegistry } from '../../adapters/registry';
import type { AdapterContext } from '../../adapters/types';
import { prisma } from '../../config/db';
import { decryptJson, encryptJson, generateRandomToken } from '../../utils/crypto';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { boundedOperation } from '../../utils/composio-trigger-lease';
import { publishChannelLifecycle } from '../../workers/channel-lifecycle.publication';
import { processChannelLifecycle } from './channel-lifecycle.runner';
import { lifecycleJson, lockLifecycleChannel, readChannelIntentTime, stageChannelLifecycle } from './channel-lifecycle.state';
import { assertChannelIdentityUpdate, channelIdentity, sameChannelIdentity } from './channel-identity';
import type {
  CreateChannelInput,
  InitiateComposioInput,
  SyncComposioInput,
  UpdateChannelInput,
} from './channels.schemas';

function isUniqueConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function requestedComposioAccount(...values: unknown[]): string | undefined {
  const ids = values.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((s) => s.trim());
  if (new Set(ids).size > 1) throw new BadRequestError('Conflicting Composio account identifiers');
  return ids[0];
}

function safeUserMetadata(value?: Record<string, unknown>): Record<string, unknown> {
  const result = { ...value };
  for (const key of ['triggerStatus', 'triggerId', 'triggerSlug', 'triggerError', 'triggerDisabledCount',
    'triggerFailedCount', 'lifecycleStatus', 'lifecycleOperationId', 'lifecycleVersion', 'desiredActive']) delete result[key];
  return result;
}

async function validateChannelAccount(workspaceId: string, input: Omit<Parameters<
  ReturnType<typeof adapterRegistry.getComposioAdapter>['validateWorkspaceConnection']
>[0], 'workspaceId'>): Promise<ValidatedComposioConnection> {
  const verified = await boundedOperation(adapterRegistry.getComposioAdapter().validateWorkspaceConnection({ workspaceId, ...input }),
    12_000, 'Composio account validation timed out');
  if (input.connectionId && verified.connectedAccountId !== input.connectionId.trim()) {
    throw new BadRequestError('Composio returned a different connected account');
  }
  return verified;
}

function sanitizeChannel(channel: Channel) {
  const { encryptedConfig: _omitted, ...safeChannel } = channel;
  const meta =
    channel.metadata && typeof channel.metadata === 'object'
      ? (channel.metadata as Record<string, unknown>)
      : {};

  return {
    ...safeChannel,
    hasEncryptedConfig: Boolean(channel.encryptedConfig),
    desiredActive: typeof meta.desiredActive === 'boolean' ? meta.desiredActive : channel.isActive,
    lifecycleStatus: typeof meta.lifecycleStatus === 'string' ? meta.lifecycleStatus : null,
    lifecycleVersion: typeof meta.lifecycleVersion === 'number' ? meta.lifecycleVersion : null,
    composioEntityId:
      typeof meta.composioEntityId === 'string' ? meta.composioEntityId : null,
    composioConnectionId:
      typeof meta.composioConnectionId === 'string'
        ? meta.composioConnectionId
        : channel.provider === 'COMPOSIO'
          ? channel.externalAccountId
          : null,
  };
}

function mapToPrismaChannelType(raw?: string, toolkit?: string): ChannelType {
  if (raw === 'WHATSAPP' || raw === 'INSTAGRAM' || raw === 'EMAIL') {
    return raw;
  }
  if (raw === 'COMPOSIO_APP' || raw === 'CUSTOM') {
    return 'CUSTOM';
  }
  const slug = (toolkit ?? '').toLowerCase();
  if (slug.includes('whatsapp')) return 'WHATSAPP';
  if (slug.includes('instagram')) return 'INSTAGRAM';
  if (slug.includes('gmail') || slug.includes('outlook') || slug.includes('mail')) {
    return 'EMAIL';
  }
  return 'CUSTOM';
}

function formatToolkitDisplayName(toolkit: string): string {
  const names: Record<string, string> = {
    whatsapp: 'WhatsApp',
    instagram: 'Instagram',
    gmail: 'Gmail (Email)',
    googlecalendar: 'Google Calendar',
    slack: 'Slack',
    hubspot: 'HubSpot',
    shopify: 'Shopify',
  };
  return (
    names[toolkit.toLowerCase()] ??
    toolkit.charAt(0).toUpperCase() + toolkit.slice(1)
  );
}

export class ChannelsService {
  private async reconcileCommitted(
    workspaceId: string, staged: ChannelLifecycle, prevalidated?: ValidatedComposioConnection,
  ) {
    try {
      await processChannelLifecycle(staged.channelId, { expectedOperationId: staged.operationId, prevalidated });
    } catch {
      // A committed intent (and any claimed attempt) is recovered by the worker.
      await publishChannelLifecycle(staged);
    }
    return prisma.channel.findFirstOrThrow({ where: { id: staged.channelId, workspaceId } });
  }

  public async list(workspaceId: string) {
    const channels = await prisma.channel.findMany({
      where: { workspaceId, disconnectedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return channels.map(sanitizeChannel);
  }

  public async getById(workspaceId: string, channelId: string) {
    const channel = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId, disconnectedAt: null },
    });
    if (!channel) {
      throw new NotFoundError('Channel');
    }
    return sanitizeChannel(channel);
  }

  public async create(workspaceId: string, input: CreateChannelInput) {
    if (input.provider === 'COMPOSIO') {
      if (input.type === 'WEB_WIDGET') throw new BadRequestError('WEB_WIDGET channels cannot use the Composio provider');
      const requestedAt = await readChannelIntentTime();
      const connectionId = requestedComposioAccount(input.externalAccountId, input.config.connectedAccountId, input.metadata.composioConnectionId);
      if (!connectionId) throw new BadRequestError('A verified Composio connectedAccountId is required');
      const validated = await validateChannelAccount(workspaceId, { connectionId, expectedChannelType: input.type,
        toolkit: typeof input.metadata.toolkit === 'string' ? input.metadata.toolkit : undefined });
      try {
        const staged = await prisma.$transaction(async (tx) => {
          const channel = await tx.channel.create({ data: {
            workspaceId, type: input.type, provider: 'COMPOSIO', name: input.name,
            externalAccountId: validated.connectedAccountId, isActive: false,
            encryptedConfig: encryptJson({ ...input.config, composioUserId: workspaceId,
              connectedAccountId: validated.connectedAccountId, toolkit: validated.toolkit }),
            metadata: { ...safeUserMetadata(input.metadata), toolkit: validated.toolkit, composioEntityId: workspaceId,
              composioConnectionId: validated.connectedAccountId, authConfigId: validated.authConfigId } as Prisma.InputJsonValue,
          } });
          return stageChannelLifecycle(tx, channel, 'ACTIVATE', requestedAt);
        });
        return sanitizeChannel(await this.reconcileCommitted(workspaceId, staged, validated));
      } catch (err) {
        if (isUniqueConflict(err)) throw new ConflictError('This Composio connected account is already registered to a channel');
        throw err;
      }
    }

    const widgetPublicKey =
      input.type === 'WEB_WIDGET' ? `wk_${generateRandomToken(16)}` : null;

    const configToEncrypt: Record<string, unknown> = {
      ...input.config,
      ...(widgetPublicKey ? { widgetPublicKey } : {}),
    };

    const encryptedConfig = encryptJson(configToEncrypt);

    try {
      const channel = await prisma.channel.create({
        data: {
          workspaceId,
          type: input.type,
          provider: input.provider,
          name: input.name,
          externalAccountId: input.externalAccountId,
          encryptedConfig,
          widgetPublicKey,
          metadata: input.metadata as Prisma.InputJsonValue,
        },
      });

      return sanitizeChannel(channel);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictError(
          'This external account is already registered to another channel',
        );
      }
      throw err;
    }
  }

  public async update(workspaceId: string, channelId: string, input: UpdateChannelInput) {
    const snapshot = await prisma.channel.findFirst({ where: { id: channelId, workspaceId } });
    if (!snapshot) throw new NotFoundError('Channel');
    const requestedAt = snapshot.provider === 'COMPOSIO' ? await readChannelIntentTime() : new Date();
    const suppliedAccount = snapshot.provider === 'COMPOSIO' ? requestedComposioAccount(
      input.externalAccountId, input.config?.connectedAccountId, input.metadata?.composioConnectionId,
    ) : undefined;
    const initialConfig = snapshot.encryptedConfig ? decryptJson<Record<string, unknown>>(snapshot.encryptedConfig) : {};
    const initialIdentity = channelIdentity(snapshot, initialConfig);
    // Validate caller-supplied account ownership before attempting to bind it.
    // A disable with unchanged identity needs no preflight or remote access.
    const prevalidated = suppliedAccount && suppliedAccount !== initialIdentity.adapterAccountId && input.isActive !== false
      ? await validateChannelAccount(workspaceId, {
        connectionId: suppliedAccount, expectedChannelType: snapshot.type,
        toolkit: typeof input.metadata?.toolkit === 'string' ? input.metadata.toolkit : undefined,
      }) : undefined;
    let result: { channel: Channel; staged?: ChannelLifecycle };
    try {
      result = await prisma.$transaction(async (tx) => {
        const existing = await lockLifecycleChannel(tx, workspaceId, channelId);
        const provider = input.provider ?? existing.provider;
        const config = existing.encryptedConfig ? decryptJson<Record<string, unknown>>(existing.encryptedConfig) : {};
        const meta = lifecycleJson(existing.metadata);
        const nextMeta = { ...meta, ...safeUserMetadata(input.metadata) };
        const before = channelIdentity(existing, { ...config, widgetPublicKey: config.widgetPublicKey ?? existing.widgetPublicKey });
        let nextConfig = { ...config, ...(input.config ?? {}) };
        let externalAccountId = input.externalAccountId === undefined ? existing.externalAccountId : input.externalAccountId;
        if (provider !== existing.provider) {
          assertChannelIdentityUpdate(before, { ...before, provider }, true);
        }
        if (provider === 'COMPOSIO') {
          for (const key of ['toolkit', 'composioConnectionId', 'composioEntityId', 'authConfigId']) {
            if (key in meta) nextMeta[key] = meta[key];
            else delete nextMeta[key];
          }
          if (typeof input.metadata?.toolkit === 'string' && typeof meta.toolkit === 'string' &&
              input.metadata.toolkit.trim().toLowerCase() !== meta.toolkit) {
            throw new ConflictError('Changing a connected toolkit requires a separate channel');
          }
          if (suppliedAccount && suppliedAccount !== before.adapterAccountId) {
            const nextId = prevalidated?.connectedAccountId ?? suppliedAccount;
            assertChannelIdentityUpdate(before, {
              ...before, externalAccountId: nextId, adapterAccountId: nextId,
            }, await tx.conversation.count({ where: { channelId, workspaceId } }) > 0);
            if (!prevalidated || prevalidated.connectedAccountId !== suppliedAccount) {
              throw new BadRequestError('A verified Composio account is required before binding');
            }
            externalAccountId = prevalidated.connectedAccountId;
            Object.assign(nextMeta, { toolkit: prevalidated.toolkit, composioEntityId: workspaceId,
              composioConnectionId: externalAccountId, authConfigId: prevalidated.authConfigId });
          }
          nextConfig = { ...nextConfig, composioUserId: workspaceId,
            connectedAccountId: externalAccountId ?? before.adapterAccountId,
            toolkit: typeof nextMeta.toolkit === 'string' ? nextMeta.toolkit : config.toolkit,
          };
          if (input.isActive === true && !externalAccountId) {
            throw new BadRequestError('A verified Composio account is required before activating');
          }
        }
        const after = channelIdentity({ provider, type: existing.type, externalAccountId }, {
          ...nextConfig, widgetPublicKey: nextConfig.widgetPublicKey ?? existing.widgetPublicKey,
        });
        if (!sameChannelIdentity(before, after)) {
          assertChannelIdentityUpdate(before, after, await tx.conversation.count({ where: { channelId, workspaceId } }) > 0);
        }

        const lifecycleIntent = provider === 'COMPOSIO'
          ? input.isActive === false ? (existing.disconnectedAt ? 'DISCONNECT' : 'DEACTIVATE')
            : input.isActive === true || (prevalidated && existing.isActive) ? 'ACTIVATE' : undefined
          : undefined;
        const channel = await tx.channel.update({ where: { id: channelId }, data: {
          name: input.name, externalAccountId, metadata: nextMeta as Prisma.InputJsonValue,
          encryptedConfig: input.config || prevalidated ? encryptJson(nextConfig) : existing.encryptedConfig,
          isActive: provider === 'NATIVE' ? input.isActive : undefined,
        } });
        if (!lifecycleIntent) return { channel };
        const staged = await stageChannelLifecycle(tx, channel, lifecycleIntent, requestedAt);
        return { channel, staged };
      });
    } catch (err) {
      if (isUniqueConflict(err)) throw new ConflictError('This external account is already registered to another channel');
      throw err;
    }
    return sanitizeChannel(result.staged
      ? await this.reconcileCommitted(workspaceId, result.staged, prevalidated)
      : result.channel);
  }

  public async remove(workspaceId: string, channelId: string) {
    const requestedAt = await readChannelIntentTime();
    const staged = await prisma.$transaction(async (tx) => {
      const existing = await lockLifecycleChannel(tx, workspaceId, channelId);
      if (existing.provider === 'COMPOSIO') return stageChannelLifecycle(tx, existing, 'DISCONNECT', requestedAt);
      await tx.channel.delete({ where: { id: channelId } });
      return null;
    });
    if (staged) await this.reconcileCommitted(workspaceId, staged);
  }

  public async initiateComposioConnect(
    workspaceId: string,
    input: InitiateComposioInput,
  ): Promise<{ redirectUrl: string; connectionRequestId?: string }> {
    const channelType = mapToPrismaChannelType(input.channelType, input.toolkit);
    const adapter = adapterRegistry.getAdapter(channelType, 'COMPOSIO');

    const result = await adapter.executeAction(
      {
        actionName: 'COMPOSIO_CREATE_CONNECT_LINK',
        entityId: workspaceId,
        params: {
          toolkit: input.toolkit,
          redirectUrl: input.redirectUrl,
        },
      },
      {
        channelId: 'composio-initiate',
        workspaceId,
        channelType,
        provider: 'COMPOSIO',
        externalAccountId: null,
        config: { composioUserId: workspaceId },
      },
    );

    const redirectUrl =
      typeof result.data.redirectUrl === 'string' ? result.data.redirectUrl : '';
    if (!redirectUrl) {
      throw new BadRequestError('Failed to obtain Composio Connect Link URL');
    }

    return {
      redirectUrl,
      connectionRequestId:
        typeof result.data.connectionRequestId === 'string'
          ? result.data.connectionRequestId
          : undefined,
    };
  }

  public async syncComposioConnection(workspaceId: string, input: SyncComposioInput) {
    const requestedAt = await readChannelIntentTime();
    const validated = await validateChannelAccount(workspaceId, {
      connectionId: input.connectionId, toolkit: input.toolkit,
      expectedChannelType: input.channelType ? mapToPrismaChannelType(input.channelType, input.toolkit) : undefined,
    });
    const { connectedAccountId, toolkit, authConfigId } = validated;
    const stage = () => prisma.$transaction(async (tx) => {
      const match = await tx.channel.findUnique({
        where: { provider_externalAccountId: { provider: 'COMPOSIO', externalAccountId: connectedAccountId } },
      });
      if (match && match.workspaceId !== workspaceId) {
        throw new ConflictError('This external account is already registered to another channel');
      }
      const existing = match ? await lockLifecycleChannel(tx, workspaceId, match.id) : null;
      const type = input.channelType ? mapToPrismaChannelType(input.channelType, toolkit)
        : existing?.type ?? mapToPrismaChannelType(undefined, toolkit);
      const config = existing?.encryptedConfig ? decryptJson<Record<string, unknown>>(existing.encryptedConfig) : {};
      if (existing) {
        assertChannelIdentityUpdate(channelIdentity(existing, config),
          channelIdentity({ ...existing, type }, { ...config, connectedAccountId }), true);
        const legacy = lifecycleJson(existing.metadata).composioConnectionId;
        if (typeof legacy === 'string' && legacy.trim() && legacy.trim() !== connectedAccountId) {
          throw new ConflictError('Stored channel account identifiers conflict; preserve this channel and reconnect separately');
        }
      }
      const values = {
        name: input.displayName?.trim() || existing?.name || formatToolkitDisplayName(toolkit),
        encryptedConfig: encryptJson({ ...config, composioUserId: workspaceId, connectedAccountId, toolkit }),
        metadata: { ...lifecycleJson(existing?.metadata), toolkit, composioEntityId: workspaceId,
          composioConnectionId: connectedAccountId, authConfigId } as Prisma.InputJsonValue,
      };
      const channel = existing ? await tx.channel.update({ where: { id: existing.id }, data: values })
        : await tx.channel.create({ data: { ...values, workspaceId, type, provider: 'COMPOSIO',
          externalAccountId: connectedAccountId, isActive: false } });
      return stageChannelLifecycle(tx, channel, 'ACTIVATE', requestedAt);
    });
    let staged: ChannelLifecycle;
    try {
      staged = await stage();
    } catch (err) {
      if (!isUniqueConflict(err)) throw err;
      // Another authorized sync may have created the very same account.
      staged = await stage();
    }
    return sanitizeChannel(await this.reconcileCommitted(workspaceId, staged, validated));
  }

  public toAdapterContext(channel: Channel): AdapterContext {
    const config = channel.encryptedConfig
      ? decryptJson<Record<string, unknown>>(channel.encryptedConfig)
      : {};

    if (channel.widgetPublicKey && !config.widgetPublicKey) {
      config.widgetPublicKey = channel.widgetPublicKey;
    }

    return {
      channelId: channel.id,
      workspaceId: channel.workspaceId,
      channelType: channel.type,
      provider: channel.provider,
      externalAccountId: channel.externalAccountId,
      config,
    };
  }
}

export const channelsService = new ChannelsService();
