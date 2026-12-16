import { Prisma, type Channel, type ChannelType } from '@prisma/client';
import { ComposioAdapter } from '../../adapters/composio.adapter';
import { adapterRegistry } from '../../adapters/registry';
import type { AdapterContext } from '../../adapters/types';
import { prisma } from '../../config/db';
import { decryptJson, encryptJson, generateRandomToken } from '../../utils/crypto';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { assertChannelIdentityUpdate, channelIdentity, sameChannelIdentity } from './channel-identity';
import type {
  CreateChannelInput,
  InitiateComposioInput,
  SyncComposioInput,
  UpdateChannelInput,
} from './channels.schemas';

function jsonRecord(value: Prisma.JsonValue | undefined): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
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

type ChannelTransaction = Pick<typeof prisma, "channel" | "conversation" | "$queryRaw">;

export class ChannelsService {
  // Serialize sync, PATCH and disconnect for a workspace, including remote effects.
  private withLifecycle<T>(workspaceId: string, fn: (tx: ChannelTransaction) => Promise<T>) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${'channel-lifecycle:' + workspaceId}, 0))`;
      return fn(tx);
    }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 90_000 });
  }

  private async lockChannel(tx: ChannelTransaction, workspaceId: string, channelId: string) {
    await tx.$queryRaw`SELECT "id" FROM "Channel" WHERE "id" = ${channelId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
    const channel = await tx.channel.findFirst({ where: { id: channelId, workspaceId } });
    if (!channel) throw new NotFoundError('Channel');
    return channel;
  }

  public async list(workspaceId: string) {
    const channels = await prisma.channel.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    return channels.map(sanitizeChannel);
  }

  public async getById(workspaceId: string, channelId: string) {
    const channel = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId },
    });
    if (!channel) {
      throw new NotFoundError('Channel');
    }
    return sanitizeChannel(channel);
  }

  public async create(workspaceId: string, input: CreateChannelInput) {
    if (input.provider === 'COMPOSIO') {
      if (input.type === 'WEB_WIDGET') {
        throw new BadRequestError('WEB_WIDGET channels cannot use the Composio provider');
      }

      const candidateConnectionId =
        input.externalAccountId?.trim() ||
        (typeof input.config.connectedAccountId === 'string'
          ? input.config.connectedAccountId.trim()
          : '') ||
        (typeof input.metadata.composioConnectionId === 'string'
          ? input.metadata.composioConnectionId.trim()
          : '');

      if (!candidateConnectionId) {
        throw new BadRequestError(
          'A verified Composio connectedAccountId (externalAccountId) is required',
        );
      }

      const requestedToolkit =
        typeof input.metadata.toolkit === 'string' ? input.metadata.toolkit : undefined;

      const composioAdapter = adapterRegistry.getAdapter(
        input.type,
        'COMPOSIO',
      ) as ComposioAdapter;

      const validated = await composioAdapter.validateWorkspaceConnection({
        workspaceId,
        connectionId: candidateConnectionId,
        toolkit: requestedToolkit,
        expectedChannelType: input.type,
      });

      const encryptedConfig = encryptJson({
        ...input.config,
        composioUserId: workspaceId,
        connectedAccountId: validated.connectedAccountId,
        toolkit: validated.toolkit,
      });

      const metadata = {
        ...input.metadata,
        toolkit: validated.toolkit,
        composioEntityId: workspaceId,
        composioConnectionId: validated.connectedAccountId,
        authConfigId: validated.authConfigId,
      };

      try {
        const channel = await prisma.channel.create({
          data: {
            workspaceId,
            type: input.type,
            provider: 'COMPOSIO',
            name: input.name,
            externalAccountId: validated.connectedAccountId,
            encryptedConfig,
            widgetPublicKey: null,
            metadata: metadata as Prisma.InputJsonValue,
          },
        });
        return sanitizeChannel(channel);
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          throw new ConflictError(
            'This Composio connected account is already registered to a channel',
          );
        }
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
    return this.withLifecycle(workspaceId, async (tx) => {
      const existing = await this.lockChannel(tx, workspaceId, channelId);
      const provider = input.provider ?? existing.provider;
      const config = existing.encryptedConfig
        ? decryptJson<Record<string, unknown>>(existing.encryptedConfig)
        : {};
      const currentMeta = jsonRecord(existing.metadata);
      const nextMeta = { ...currentMeta, ...(input.metadata ?? {}) };
      for (const key of ['triggerStatus', 'triggerId', 'triggerSlug', 'triggerError', 'triggerFailedCount']) {
        if (key in currentMeta) nextMeta[key] = currentMeta[key];
        else delete nextMeta[key];
      }
      let nextConfig = { ...config, ...(input.config ?? {}) };
      let externalAccountId = input.externalAccountId === undefined
        ? existing.externalAccountId : input.externalAccountId;
      const before = channelIdentity(existing, {
        ...config, widgetPublicKey: config.widgetPublicKey ?? existing.widgetPublicKey,
      });
      const checkIdentity = async () => {
        const after = channelIdentity({ provider, type: existing.type, externalAccountId }, {
          ...nextConfig, widgetPublicKey: nextConfig.widgetPublicKey ?? existing.widgetPublicKey,
        });
        if (!sameChannelIdentity(before, after)) {
          const hasHistory = await tx.conversation.count({ where: { channelId } }) > 0;
          assertChannelIdentityUpdate(before, after, hasHistory);
        }
      };
      try {
        if (provider === 'COMPOSIO') {
          if (existing.type === 'WEB_WIDGET') {
            throw new BadRequestError('WEB_WIDGET channels cannot use the Composio provider');
          }
          const adapter = adapterRegistry.getComposioAdapter();
          const requestedId = [input.externalAccountId, input.config?.connectedAccountId, input.metadata?.composioConnectionId]
            .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
            .map((v) => v.trim());
          if (new Set(requestedId).size > 1) {
            throw new BadRequestError('Conflicting Composio account identifiers');
          }
          const connectionId = requestedId[0] ?? before.adapterAccountId;
          const changedAccount = requestedId.some((id) => id !== before.adapterAccountId);
          const activating = input.isActive === true;
          const deactivating = input.isActive === false;
          if (input.externalAccountId === null && existing.externalAccountId) {
            await checkIdentity();
          }
          if (changedAccount || activating || (existing.isActive && !deactivating) ||
              input.provider !== undefined || input.metadata?.toolkit !== undefined) {
            if (!connectionId) throw new BadRequestError('A verified Composio connectedAccountId is required');
            const validated = await adapter.validateWorkspaceConnection({
              workspaceId, connectionId, expectedChannelType: existing.type,
              toolkit: typeof nextMeta.toolkit === 'string' ? nextMeta.toolkit : undefined,
            });
            externalAccountId = validated.connectedAccountId;
            nextConfig = { ...nextConfig, composioUserId: workspaceId, connectedAccountId: externalAccountId, toolkit: validated.toolkit };
            Object.assign(nextMeta, {
              toolkit: validated.toolkit, composioEntityId: workspaceId,
              composioConnectionId: externalAccountId, authConfigId: validated.authConfigId,
            });
            await checkIdentity();
            if (changedAccount) {
              const registered = await tx.channel.findUnique({ where: { provider_externalAccountId: { provider: 'COMPOSIO', externalAccountId } } });
              if (registered && registered.id !== existing.id) throw new ConflictError('This external account is already registered to another channel');
            }
            if (!deactivating && (activating || (changedAccount && existing.isActive))) {
              Object.assign(nextMeta, await adapter.ensureInboundTrigger({
                workspaceId, connectedAccountId: externalAccountId, toolkit: validated.toolkit,
              }));
            }
          } else {
            await checkIdentity();
            if (input.config) {
              nextConfig = { ...nextConfig, connectedAccountId: before.adapterAccountId, composioUserId: workspaceId };
            }
            for (const key of ['toolkit', 'composioConnectionId', 'composioEntityId', 'authConfigId']) {
              if (key in currentMeta) nextMeta[key] = currentMeta[key];
              else delete nextMeta[key];
            }
          }
          if (deactivating && externalAccountId) {
            const result = await adapter.disableInboundTriggers({ connectedAccountId: externalAccountId });
            Object.assign(nextMeta, {
              triggerStatus: result.status, triggerError: result.error, triggerFailedCount: result.failedCount,
            });
          }
        } else {
          await checkIdentity();
        }
        const updated = await tx.channel.update({
          where: { id: channelId },
          data: {
            name: input.name, provider, externalAccountId, isActive: input.isActive,
            encryptedConfig: input.config || provider === 'COMPOSIO' ? encryptJson(nextConfig) : existing.encryptedConfig,
            metadata: nextMeta as Prisma.InputJsonValue,
          },
        });
        return sanitizeChannel(updated);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictError('This external account is already registered to another channel');
        }
        throw err;
      }
    });
  }

  public async remove(workspaceId: string, channelId: string) {
    const failed = await this.withLifecycle(workspaceId, async (tx) => {
      const existing = await this.lockChannel(tx, workspaceId, channelId);
      if (existing.provider === 'COMPOSIO' && existing.externalAccountId) {
        const result = await adapterRegistry.getComposioAdapter().disableInboundTriggers({
          connectedAccountId: existing.externalAccountId,
        });
        if (result.status !== 'DISABLED') {
          await tx.channel.update({
            where: { id: channelId },
            data: { isActive: false, metadata: {
              ...jsonRecord(existing.metadata),
              triggerStatus: result.status, triggerError: result.error, triggerFailedCount: result.failedCount,
            } as Prisma.InputJsonValue },
          });
          return true;
        }
      }
      await tx.channel.delete({ where: { id: channelId } });
      return false;
    });
    if (failed) throw new ConflictError('Channel disabled locally; some external triggers could not be disabled. Retry disconnect.');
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
    return this.withLifecycle(workspaceId, async (tx) => {
      const adapter = adapterRegistry.getComposioAdapter();
      const validated = await adapter.validateWorkspaceConnection({
        workspaceId, connectionId: input.connectionId, toolkit: input.toolkit,
        expectedChannelType: input.channelType ? mapToPrismaChannelType(input.channelType, input.toolkit) : undefined,
      });
      const { connectedAccountId, toolkit, authConfigId } = validated;
      const match = await tx.channel.findUnique({
        where: { provider_externalAccountId: { provider: 'COMPOSIO', externalAccountId: connectedAccountId } },
      });
      if (match && match.workspaceId !== workspaceId) {
        throw new ConflictError('This external account is already registered to another channel');
      }
      const existing = match ? await this.lockChannel(tx, workspaceId, match.id) : null;
      const type = input.channelType ? mapToPrismaChannelType(input.channelType, toolkit)
        : existing?.type ?? mapToPrismaChannelType(undefined, toolkit);
      if (existing && existing.type !== type) {
        const current = channelIdentity(existing, {});
        assertChannelIdentityUpdate(current, { ...current, type }, true);
      }
      const config = existing?.encryptedConfig ? decryptJson<Record<string, unknown>>(existing.encryptedConfig) : {};
      if (existing) {
        assertChannelIdentityUpdate(channelIdentity(existing, config),
          channelIdentity(existing, { ...config, connectedAccountId }), true);
        const legacyAccount = jsonRecord(existing.metadata).composioConnectionId;
        if (typeof legacyAccount === 'string' && legacyAccount.trim() && legacyAccount.trim() !== connectedAccountId) {
          throw new ConflictError('Stored channel account identifiers conflict; preserve this channel and reconnect separately');
        }
      }
      const triggers = await adapter.ensureInboundTrigger({ workspaceId, connectedAccountId, toolkit });
      const encryptedConfig = encryptJson({ ...config, composioUserId: workspaceId, connectedAccountId, toolkit });
      const metadata = {
        ...jsonRecord(existing?.metadata),
        toolkit, composioEntityId: workspaceId, composioConnectionId: connectedAccountId,
        authConfigId, ...triggers, triggerFailedCount: 0,
      };
      try {
        const data = { name: input.displayName?.trim() || existing?.name || formatToolkitDisplayName(toolkit),
          encryptedConfig, metadata: metadata as Prisma.InputJsonValue, isActive: true };
        const saved = existing
          ? await tx.channel.update({ where: { id: existing.id }, data })
          : await tx.channel.create({ data: { ...data, workspaceId, type, provider: 'COMPOSIO', externalAccountId: connectedAccountId } });
        return sanitizeChannel(saved);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictError('This Composio connected account is already registered to another channel');
        }
        throw err;
      }
    });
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
