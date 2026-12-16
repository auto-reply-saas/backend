import { describe, expect, it, vi } from 'vitest';
import type Redis from 'ioredis';
import { withComposioTriggerLease as withLease } from '../src/utils/composio-trigger-lease';

function mockRedis() {
  let holder: string | null = null;
  const set = vi.fn(async (_key: string, token: string) => {
    if (holder) return null;
    holder = token;
    return 'OK';
  });
  const evalCommand = vi.fn(async (script: string, _: number, _key: string, token: string) => {
    if (holder !== token) return 0;
    if (script.includes("'DEL'")) holder = null;
    return 1;
  });
  return { client: { set, eval: evalCommand } as unknown as Pick<Redis,'set'|'eval'>,
    set, evalCommand, replace: (newHolder: string) => { holder = newHolder; },
    owner: () => holder };
}
describe('Composio trigger lease', () => {
  it('serializes concurrent registration and disable work on the same account', async () => {
    const {client, set} = mockRedis();
    const order: string[] = [];
    await Promise.all([
      withLease(client, 'account', async (lease) => {
        await lease.checkpoint();
        order.push('first:start');
        await new Promise((r) => setTimeout(r, 25));
        order.push('first:end');
      }, { delayMs: 5 }),
      withLease(client, 'account', async (lease) => {
        await lease.checkpoint();
        order.push('second:start');
      }, { delayMs: 5 }),
    ]);
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    expect(new Set(set.mock.calls.map((call) => call[1])).size).toBe(2);
  });
  it('does not run mutations after Redis acquisition errors', async () => {
    const {client, set} = mockRedis();
    set.mockRejectedValueOnce(new Error('offline'));
    const mutate = vi.fn();
    await expect(withLease(client, 'account', mutate)).rejects.toThrow(/unavailable/);
    expect(mutate).not.toHaveBeenCalled();
  });
  it('does not mutate if acquisition times out or a competing owner holds the lock', async () => {
    const {client, set, replace} = mockRedis();
    const mutate = vi.fn();
    set.mockImplementationOnce(() => new Promise<"OK" | null>(() => undefined));
    await expect(withLease(client, 'account', mutate, { commandMs: 5 })).rejects.toThrow();
    replace('other');
    await expect(withLease(client, 'account', mutate, { attempts: 2, delayMs: 2 })).rejects.toThrow(/busy/);
    expect(mutate).not.toHaveBeenCalled();
  });
  it('detects a lost lease before another mutation and never deletes another owner', async () => {
    const {client, replace, owner} = mockRedis();
    const mutate = vi.fn();
    await expect(withLease(client, 'account', async (lease) => {
      replace('new-owner');
      await lease.checkpoint();
      mutate();
    })).rejects.toThrow(/lease lost/);
    expect(mutate).not.toHaveBeenCalled();
    expect(owner()).toBe('new-owner');
  });
  it('aborts in-flight provider work when the heartbeat loses the lease', async () => {
    const { client, replace } = mockRedis();
    await withLease(client, 'account', async ({ signal }) => {
      const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      replace('replacement');
      await aborted;
      expect(signal.aborted).toBe(true);
    }, { heartbeatMs: 5 });
  });
  it('renews during slow work and retains the cooldown after an uncertain remote mutation', async () => {
    const {client, evalCommand, owner} = mockRedis();
    await withLease(client, 'account', async (lease) => {
      await new Promise((r) => setTimeout(r, 28));
      lease.markUncertain();
    }, { heartbeatMs: 5 });
    expect(evalCommand.mock.calls.filter(([script]) => script.includes("'PEXPIRE'")).length).toBeGreaterThan(1);
    expect(owner()).not.toBeNull();
    expect(evalCommand.mock.calls.every(([script]) => !script.includes("'DEL'"))).toBe(true);
  });
});
