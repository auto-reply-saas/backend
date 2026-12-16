import type { Channel, ChannelType, Prisma } from '@prisma/client';
import { adapterRegistry } from '../../adapters/registry';
import type { AdapterContext } from '../../adapters/types';
import { prisma } from '../../config/db';
import { decryptJson, encryptJson, generateRandomToken } from '../../utils/crypto';
import { BadRequestError, NotFoundError } from '../../utils/errors';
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
    const widgetPublicKey =
      input.type === 'WEB_WIDGET' ? `wk_${generateRandomToken(16)}` : null;

    const configToEncrypt: Record<string, unknown> = {
      ...input.config,
      ...(widgetPublicKey ? { widgetPublicKey } : {}),
    };

    const encryptedConfig = encryptJson(configToEncrypt);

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
  }

  public async update(workspaceId: string, channelId: string, input: UpdateChannelInput) {
    const existing = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId },
    });

    if (!existing) {
      throw new NotFoundError('Channel');
    }

    let encryptedConfig = existing.encryptedConfig;
    if (input.config) {
      const current = existing.encryptedConfig
        ? decryptJson<Record<string, unknown>>(existing.encryptedConfig)
        : {};
      encryptedConfig = encryptJson({
        ...current,
        ...input.config,
      });
    }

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
  }

  public async remove(workspaceId: string, channelId: string) {
    const existing = await prisma.channel.findFirst({
      where: { id: channelId, workspaceId },
      select: { id: true },
    });

    if (!existing) {
      throw new NotFoundError('Channel');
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

    const result = await adapter.executeAction(
      {
        actionName: 'COMPOSIO_SYNC_CONNECTION',
        entityId: workspaceId,
        params: {
          connectionId: input.connectionId,
          toolkit: input.toolkit,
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
        OR: [
          { externalAccountId: connectedAccountId },
          {
            AND: [
              { type: finalType },
              {
                metadata: {
                  path: ['toolkit'],
                  equals: resolvedToolkit,
                },
              },
            ],
          },
        ],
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
    };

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
