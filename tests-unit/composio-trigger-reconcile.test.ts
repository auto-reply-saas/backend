import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  holder: null as string | null,
  list: vi.fn(), create: vi.fn(), enable: vi.fn(), disable: vi.fn(),
}));
vi.mock('../src/config/env', () => ({ env: { COMPOSIO_API_KEY: 'mock-key' } }));
vi.mock('../src/config/db', () => ({ prisma: {} }));
vi.mock('../src/utils/logger', () => ({ createLogger: () => ({ warn() {} }) }));
vi.mock('../src/config/redis', () => ({ redis: {
  async set(_key: string, token: string) {
    if (state.holder) return null;
    state.holder = token; return 'OK';
  },
  async eval(script: string, _: number, _key: string, token: string) {
    if (state.holder !== token) return 0;
    if (script.includes("'DEL'")) state.holder = null;
    return 1;
  },
} }));
vi.mock('@composio/core', () => ({ Composio: class {
  triggers = { listActive: state.list, create: state.create, enable: state.enable, disable: state.disable };
} }));

import { ComposioAdapter } from '../src/adapters/composio.adapter';
const adapter = new ComposioAdapter();
const params = { workspaceId: 'ws', connectedAccountId: 'account', toolkit: 'gmail' };
beforeEach(() => {
  state.holder = null;
  state.list.mockReset();
  state.create.mockReset();
  state.enable.mockReset();
  state.disable.mockReset();
});

describe('Composio trigger provider reconciliation', () => {
  it('creates only once when an overlapping sync sees the resulting existing trigger', async () => {
    state.list.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [{ id: 'id', disabledAt: null }] });
    state.create.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { triggerId: 'id' };
    });
    const results = await Promise.all([adapter.ensureInboundTrigger(params), adapter.ensureInboundTrigger(params)]);
    expect(results.map((r) => r.triggerId)).toEqual(['id', 'id']);
    expect(state.create).toHaveBeenCalledTimes(1);
  });
  it('walks later pages and re-enables a matching disabled trigger instead of recreating', async () => {
    state.list.mockResolvedValueOnce({ items: [], nextCursor: 'two' })
      .mockResolvedValueOnce({ items: [{ id: 'last', disabledAt: 'yesterday' }], nextCursor: null });
    state.enable.mockResolvedValueOnce({ status: 'success' });
    expect(await adapter.ensureInboundTrigger(params)).toMatchObject({ triggerStatus: 'ACTIVE', triggerId: 'last' });
    expect(state.list).toHaveBeenNthCalledWith(2, expect.objectContaining({ showDisabled: true, cursor: 'two' }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(state.create).not.toHaveBeenCalled();
  });
  it('reports partial disable and retries only remaining triggers after lease expiry', async () => {
    state.list.mockResolvedValueOnce({ items: [{ id: 'one', disabledAt: null }, { id: 'two', disabledAt: null }] });
    state.disable.mockResolvedValueOnce({ status: 'success' }).mockRejectedValueOnce(new Error('uncertain'));
    expect(await adapter.disableInboundTriggers(params)).toMatchObject({ status: 'PARTIAL', disabledCount: 1, failedCount: 1 });
    expect(state.holder).not.toBeNull();
    // Emulate the cooldown elapsing; the provider is queried again.
    state.holder = null;
    state.list.mockResolvedValueOnce({ items: [{ id: 'one', disabledAt: 'now' }, { id: 'two', disabledAt: null }] });
    state.disable.mockResolvedValueOnce({ status: 'success' });
    expect(await adapter.disableInboundTriggers(params)).toMatchObject({ status: 'DISABLED', disabledCount: 1, failedCount: 0 });
    expect(state.disable.mock.calls.map(([id]) => id)).toEqual(['one', 'two', 'two']);
  });
  it('never reports an explicit provider failure as a confirmed disable', async () => {
    state.list.mockResolvedValueOnce({ items: [{ id: 'id', disabledAt: null }] });
    state.disable.mockResolvedValueOnce({ status: 'failed' });
    expect(await adapter.disableInboundTriggers(params)).toMatchObject({ status: 'FAILED', disabledCount: 0, failedCount: 1 });
  });
});
