import { AppError } from '../../utils/errors';

export interface ChannelIdentity {
  provider: string;
  type: string;
  externalAccountId: string | null;
  adapterAccountId: string | null;
}

export function channelIdentity(
  row: Pick<ChannelIdentity, 'provider' | 'type' | 'externalAccountId'>,
  config: Record<string, unknown>,
): ChannelIdentity {
  const field =
    row.provider === 'COMPOSIO' ? 'connectedAccountId' :
    row.type === 'WHATSAPP' ? 'phoneNumberId' :
    row.type === 'INSTAGRAM' ? 'igAccountId' :
    row.type === 'WEB_WIDGET' ? 'widgetPublicKey' : null;
  const value = field ? config[field] : null;
  return {
    provider: row.provider, type: row.type, externalAccountId: row.externalAccountId,
    adapterAccountId: typeof value === 'string' && value.trim() ? value.trim() : row.externalAccountId,
  };
}

export function sameChannelIdentity(a: ChannelIdentity, b: ChannelIdentity): boolean {
  return a.provider === b.provider && a.type === b.type &&
    a.externalAccountId === b.externalAccountId && a.adapterAccountId === b.adapterAccountId;
}

export function assertChannelIdentityUpdate(
  current: ChannelIdentity,
  next: ChannelIdentity,
  hasHistory: boolean,
): void {
  if (sameChannelIdentity(current, next)) return;
  // A different connected account gets a different channel, even for an empty inbox.
  // Initial binding on an empty channel remains supported.
  if (hasHistory || current.provider !== next.provider || current.type !== next.type ||
      current.externalAccountId || current.adapterAccountId) {
    throw new AppError(
      'Channel identity cannot be changed. Connect a different account as a separate channel.',
      409,
      'CHANNEL_IDENTITY_CONFLICT',
    );
  }
}
