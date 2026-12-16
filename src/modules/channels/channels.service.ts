import { Prisma, type Channel, type ChannelType } from '@prisma/client';
import { ComposioAdapter } from '../../adapters/composio.adapter';
import { adapterRegistry } from '../../adapters/registry';
import type { AdapterContext } from '../../adapters/types';
import { prisma } from '../../config/db';
import { decryptJson, encryptJson, generateRandomToken } from '../../utils/crypto';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import type {
  CreateChannelInput,
  InitiateComposioInput,
  SyncComposioInput,
  UpdateChannelInput,
} from './channels.schemas';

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

export class ChannelsService {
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
    const existing = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId },
    });

    if (!existing) {
      throw new NotFoundError('Channel');
    }

    const resultingProvider = input.provider ?? existing.provider;
    const currentConfig = existing.encryptedConfig
      ? decryptJson<Record<string, unknown>>(existing.encryptedConfig)
      : {};
    const currentMeta =
      existing.metadata && typeof existing.metadata === 'object'
        ? (existing.metadata as Record<string, unknown>)
        : {};

    if (resultingProvider === 'COMPOSIO') {
      if (existing.type === 'WEB_WIDGET') {
        throw new BadRequestError('WEB_WIDGET channels cannot use the Composio provider');
      }

      const nextActive = input.isActive ?? existing.isActive;
      const candidateConnectionId =
        (input.externalAccountId !== undefined
          ? input.externalAccountId?.trim() ?? ''
          : '') ||
        (typeof input.config?.connectedAccountId === 'string'
          ? input.config.connectedAccountId.trim()
          : '') ||
        (typeof input.metadata?.composioConnectionId === 'string'
          ? input.metadata.composioConnectionId.trim()
          : '') ||
        existing.externalAccountId ||
        (typeof currentConfig.connectedAccountId === 'string'
          ? currentConfig.connectedAccountId
          : '');

      const shouldValidate =
        nextActive ||
        input.provider === 'COMPOSIO' ||
        input.externalAccountId !== undefined ||
        input.config?.connectedAccountId !== undefined ||
        input.metadata?.composioConnectionId !== undefined ||
        input.metadata?.toolkit !== undefined;

      if (shouldValidate) {
        if (!candidateConnectionId) {
          throw new BadRequestError(
            'A verified Composio connectedAccountId is required for Composio channels',
          );
        }

        const requestedToolkit =
          typeof input.metadata?.toolkit === 'string'
            ? input.metadata.toolkit
            : typeof currentMeta.toolkit === 'string'
              ? currentMeta.toolkit
              : undefined;

        const composioAdapter = adapterRegistry.getAdapter(
          existing.type,
          'COMPOSIO',
        ) as ComposioAdapter;

        const validated = await composioAdapter.validateWorkspaceConnection({
          workspaceId,
          connectionId: candidateConnectionId,
          toolkit: requestedToolkit,
          expectedChannelType: existing.type,
        });

        const nextConfig = {
          ...currentConfig,
          ...(input.config ?? {}),
          composioUserId: workspaceId,
          connectedAccountId: validated.connectedAccountId,
          toolkit: validated.toolkit,
        };

        let triggerMeta: Record<string, unknown> = {};
        if (!existing.isActive || input.isActive === true || input.externalAccountId !== undefined) {
          const triggerResult = await composioAdapter.ensureInboundTrigger({
            workspaceId,
            connectedAccountId: validated.connectedAccountId,
            toolkit: validated.toolkit,
          });
          triggerMeta = {
            triggerStatus: triggerResult.triggerStatus,
            triggerSlug: triggerResult.triggerSlug,
            triggerId: triggerResult.triggerId,
            triggerError: triggerResult.triggerError,
          };
        }

        const nextMeta = {
          ...currentMeta,
          ...(input.metadata ?? {}),
          toolkit: validated.toolkit,
          composioEntityId: workspaceId,
          composioConnectionId: validated.connectedAccountId,
          authConfigId: validated.authConfigId,
          ...triggerMeta,
        };

        try {
          const updated = await prisma.channel.update({
            where: { id: channelId },
            data: {
              name: input.name,
              provider: 'COMPOSIO',
              externalAccountId: validated.connectedAccountId,
              encryptedConfig: encryptJson(nextConfig),
              isActive: input.isActive,
              metadata: nextMeta as Prisma.InputJsonValue,
            },
          });
          return sanitizeChannel(updated);
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
          ) {
            throw new ConflictError(
              'This Composio connected account is already registered to another channel',
            );
          }
          throw err;
        }
      } else if (input.isActive === false && existing.isActive && existing.externalAccountId) {
        const composioAdapter = adapterRegistry.getAdapter(
          existing.type,
          'COMPOSIO',
        ) as ComposioAdapter;
        await composioAdapter.disableInboundTriggers({
          connectedAccountId: existing.externalAccountId,
        });
        const deactivatedMeta = {
          ...currentMeta,
          ...(input.metadata ?? {}),
          triggerStatus: 'DISABLED',
        };
        const updated = await prisma.channel.update({
          where: { id: channelId },
          data: {
            name: input.name,
            isActive: false,
            metadata: deactivatedMeta as Prisma.InputJsonValue,
          },
        });
        return sanitizeChannel(updated);
      }
    }

    let encryptedConfig = existing.encryptedConfig;
    if (input.config) {
      encryptedConfig = encryptJson({
        ...currentConfig,
        ...input.config,
      });
    }

    try {
      const updated = await prisma.channel.update({
        where: { id: channelId },
        data: {
          name: input.name,
          provider: input.provider,
          externalAccountId: input.externalAccountId,
          encryptedConfig,
          isActive: input.isActive,
          metadata: input.metadata as Prisma.InputJsonValue | undefined,
        },
      });

      return sanitizeChannel(updated);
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

  public async remove(workspaceId: string, channelId: string) {
    const existing = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId },
      select: {
        id: true,
        provider: true,
        type: true,
        externalAccountId: true,
      },
    });

    if (!existing) {
      throw new NotFoundError('Channel');
    }

    if (existing.provider === 'COMPOSIO' && existing.externalAccountId) {
      const composioAdapter = adapterRegistry.getAdapter(
        existing.type,
        'COMPOSIO',
      ) as ComposioAdapter;
      await composioAdapter.disableInboundTriggers({
        connectedAccountId: existing.externalAccountId,
      });
    }

    await prisma.channel.delete({
      where: { id: channelId },
    });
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
    const mappedType = mapToPrismaChannelType(input.channelType, input.toolkit);
    const adapter = adapterRegistry.getAdapter(mappedType, 'COMPOSIO');

    const expectedChannelType = input.channelType
      ? mapToPrismaChannelType(input.channelType, input.toolkit)
      : undefined;

    const result = await adapter.executeAction(
      {
        actionName: 'COMPOSIO_SYNC_CONNECTION',
        entityId: workspaceId,
        params: {
          connectionId: input.connectionId,
          toolkit: input.toolkit,
          ...(expectedChannelType ? { expectedChannelType } : {}),
        },
      },
      {
        channelId: 'composio-sync',
        workspaceId,
        channelType: mappedType,
        provider: 'COMPOSIO',
        externalAccountId: null,
        config: { composioUserId: workspaceId },
      },
    );

    const connectedAccountId =
      typeof result.data.connectedAccountId === 'string'
        ? result.data.connectedAccountId
        : '';
    const resolvedToolkit =
      typeof result.data.toolkit === 'string'
        ? result.data.toolkit
        : input.toolkit ?? 'custom';

    if (!connectedAccountId) {
      throw new BadRequestError('No active Composio connection ID returned');
    }

    const finalType = mapToPrismaChannelType(input.channelType, resolvedToolkit);
    const displayName =
      input.displayName?.trim() || formatToolkitDisplayName(resolvedToolkit);

    const existing = await prisma.channel.findFirst({
      where: {
        workspaceId,
        provider: 'COMPOSIO',
        externalAccountId: connectedAccountId,
      },
    });

    const encryptedConfig = encryptJson({
      composioUserId: workspaceId,
      connectedAccountId,
      toolkit: resolvedToolkit,
    });

    const metadata = {
      toolkit: resolvedToolkit,
      composioEntityId: workspaceId,
      composioConnectionId: connectedAccountId,
      authConfigId:
        typeof result.data.authConfigId === 'string' ? result.data.authConfigId : null,
      triggerStatus:
        typeof result.data.triggerStatus === 'string'
          ? result.data.triggerStatus
          : 'UNSUPPORTED',
      triggerSlug:
        typeof result.data.triggerSlug === 'string' ? result.data.triggerSlug : null,
      triggerId:
        typeof result.data.triggerId === 'string' ? result.data.triggerId : null,
      triggerError:
        typeof result.data.triggerError === 'string' ? result.data.triggerError : null,
    };

    try {
      const saved = existing
        ? await prisma.channel.update({
            where: { id: existing.id },
            data: {
              type: finalType,
              name: displayName,
              externalAccountId: connectedAccountId,
              encryptedConfig,
              isActive: true,
              metadata: metadata as Prisma.InputJsonValue,
            },
          })
        : await prisma.channel.create({
            data: {
              workspaceId,
              type: finalType,
              provider: 'COMPOSIO',
              name: displayName,
              externalAccountId: connectedAccountId,
              encryptedConfig,
              isActive: true,
              metadata: metadata as Prisma.InputJsonValue,
            },
          });

      return sanitizeChannel(saved);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictError(
          'This Composio connected account is already registered to another channel',
        );
      }
      throw err;
    }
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
