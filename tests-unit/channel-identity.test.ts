import { describe, expect, it } from 'vitest';
import { assertChannelIdentityUpdate as assertUpdate, channelIdentity } from '../src/modules/channels/channel-identity';

const native = { provider: 'NATIVE', type: 'WHATSAPP', externalAccountId: 'acct-a' };
describe('Channel identity', () => {
  it('allows credential rotation and ordinary edits for the same account', () => {
    expect(() => assertUpdate(channelIdentity(native, { accessToken: 'old' }),
      channelIdentity(native, { accessToken: 'new', phoneNumberId: 'acct-a' }), true)).not.toThrow();
  });
  it('rejects account replacement even with no earlier history', () => {
    const before = channelIdentity(native, {});
    const next = channelIdentity({ ...native, externalAccountId: 'acct-b' }, {});
    expect(() => assertUpdate(before, next, false)).toThrow(/separate channel/);
  });
  it('does not allow encrypted adapter overrides to replace an account', () => {
    expect(() => assertUpdate(channelIdentity(native, {}),
      channelIdentity(native, { phoneNumberId: 'acct-b' }), true)).toThrow(/separate channel/);
  });
  it('allows first binding only while the channel has no history', () => {
    const before = channelIdentity({ ...native, externalAccountId: null }, {});
    const after = channelIdentity(native, {});
    expect(() => assertUpdate(before, after, false)).not.toThrow();
    expect(() => assertUpdate(before, after, true)).toThrow(/separate channel/);
  });
  it('does not change a channel type or provider on reconnect', () => {
    const before = channelIdentity(native, {});
    expect(() => assertUpdate(before, { ...before, provider: 'COMPOSIO' }, false)).toThrow();
    expect(() => assertUpdate(before, { ...before, type: 'CUSTOM' }, true)).toThrow();
  });
});
