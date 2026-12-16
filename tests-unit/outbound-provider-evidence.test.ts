import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterContext, UnifiedOutboundMessage } from '../src/adapters/types';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(), execute: vi.fn(), widget: vi.fn(),
}));
vi.mock('../src/config/env', () => ({ env: { COMPOSIO_API_KEY: 'test-key' } }));
vi.mock('../src/config/db', () => ({ prisma: {} }));
vi.mock('../src/config/redis', () => ({ redis: {} }));
vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ warn() {} }) }));
vi.mock('../src/realtime/widget.gateway', () => ({ emitToWidgetVisitor: mocks.widget }));
vi.mock('@composio/core', () => ({ Composio: class {
  connectedAccounts = { get: mocks.lookup };
  tools = { execute: mocks.execute };
} }));

import { ComposioAdapter } from '../src/adapters/composio.adapter';
import { InstagramNativeAdapter } from '../src/adapters/instagram.native';
import { composioReceiptId, readMetaSendResponse } from '../src/adapters/outbound-provider-evidence';
import { WebWidgetAdapter } from '../src/adapters/webwidget.adapter';
import { WhatsAppNativeAdapter } from '../src/adapters/whatsapp.native';

const message: UnifiedOutboundMessage = {
  conversationId: 'conversation-test', recipientExternalId: 'test-recipient',
  contentType: 'TEXT', text: 'test message', metadata: { idempotencyKey: 'test-message-id' },
};
const native: AdapterContext = {
  workspaceId: 'test-workspace', channelId: 'test-channel', channelType: 'WHATSAPP',
  provider: 'NATIVE', externalAccountId: 'test-account', config: { accessToken: 'test-token' },
};
const composio: AdapterContext = {
  ...native, provider: 'COMPOSIO', config: { connectedAccountId: 'test-account' },
};
const adapter = new ComposioAdapter();

beforeEach(() => {
  mocks.lookup.mockReset();
  mocks.lookup.mockResolvedValue({ id: 'test-account', userId: 'test-workspace', status: 'ACTIVE', toolkit: { slug: 'whatsapp' } });
  mocks.execute.mockReset();
  mocks.widget.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('outbound adapter evidence', () => {
  it('retains the upstream WhatsApp ID without equating acceptance with delivery', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ messages: [{ id: 'wamid.test' }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await new WhatsAppNativeAdapter().sendMessage(message, native)).toEqual({
      accepted: true, delivered: false, externalMessageId: 'wamid.test',
    });
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).not.toHaveProperty('idempotencyKey');
  });

  it('does not invent a provider receipt for a malformed Instagram success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ recipient_id: 'test-recipient' })));
    await expect(new InstagramNativeAdapter().sendMessage(message, { ...native, channelType: 'INSTAGRAM' }))
      .rejects.toMatchObject({ disposition: 'UNCERTAIN', reasonCode: 'META_RECEIPT_UNCONFIRMED' });
  });

  it.each([
    [429, undefined, 'TRANSIENT'],
    [400, 130429, 'TRANSIENT'],
    [400, 190, 'PERMANENT'],
    [403, undefined, 'PERMANENT'],
    [502, undefined, 'UNCERTAIN'],
    [408, undefined, 'UNCERTAIN'],
  ] as const)('classifies HTTP %d and Graph code %s as %s', async (status, code, disposition) => {
    const res = Response.json(code ? { error: { code } } : {}, { status });
    await expect(readMetaSendResponse(res)).rejects.toMatchObject({ disposition });
  });

  it('handles Composio preflight outage without invoking an external send', async () => {
    mocks.lookup.mockRejectedValueOnce(new Error('connection interrupted'));
    await expect(adapter.sendMessage(message, composio)).rejects.toMatchObject({ disposition: 'TRANSIENT' });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects a revoked Composio connection without invoking an external send', async () => {
    mocks.lookup.mockResolvedValueOnce({ id: 'test-account', userId: 'test-workspace', status: 'INACTIVE', toolkit: { slug: 'whatsapp' } });
    await expect(adapter.sendMessage(message, composio)).rejects.toMatchObject({ disposition: 'PERMANENT' });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('treats unsuccessful wrapper execution as uncertain and accepts a genuine nested receipt', async () => {
    mocks.execute.mockResolvedValueOnce({ successful: false }).mockResolvedValueOnce({
      successful: true, data: { response_data: { messages: [{ id: 'wamid.test' }] } },
    });
    await expect(adapter.sendMessage(message, composio)).rejects.toMatchObject({ disposition: 'UNCERTAIN' });
    expect(await adapter.sendMessage(message, composio)).toEqual({
      accepted: true, delivered: false, externalMessageId: 'wamid.test',
    });
    expect(composioReceiptId({ recipient_id: 'not-a-message' }, 'WHATSAPP')).toBeUndefined();
  });

  it('publishes a stable widget correlation ID without promising that a browser received it', async () => {
    const result = await new WebWidgetAdapter().sendMessage(message, { ...native, channelType: 'WEB_WIDGET' });
    expect(result).toMatchObject({ accepted: true, delivered: false, externalMessageId: 'widget_out_test-message-id' });
    expect(mocks.widget).toHaveBeenCalledWith(native.workspaceId, message.recipientExternalId, 'message:new',
      expect.objectContaining({ id: result.externalMessageId }));
  });
});
