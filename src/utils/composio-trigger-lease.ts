import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';

type LeaseRedis = Pick<Redis, 'set' | 'eval'>;
interface LeaseOptions { ttlMs: number; commandMs: number; heartbeatMs: number; attempts: number; delayMs: number }
const defaults: LeaseOptions = { ttlMs: 30_000, commandMs: 1_500, heartbeatMs: 5_000, attempts: 6, delayMs: 125 };
const RENEW = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export function boundedOperation<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

export async function withComposioTriggerLease<T>(
  redis: LeaseRedis, accountId: string,
  action: (lease: { checkpoint: () => Promise<void>; markUncertain: () => void; signal: AbortSignal }) => Promise<T>,
  options: Partial<LeaseOptions> = {},
): Promise<T> {
  const config = { ...defaults, ...options };
  const key = 'composio:trigger:lock:' + accountId;
  const token = randomUUID();
  const command = <R>(p: Promise<R>) => boundedOperation(p, config.commandMs, 'Redis trigger lease command timed out');
  let acquired = false;
  try {
    for (let attempt = 0; attempt < config.attempts; attempt++) {
      acquired = await command(redis.set(key, token, 'PX', config.ttlMs, 'NX')) === 'OK';
      if (acquired) break;
      if (attempt + 1 < config.attempts) {
        await new Promise<void>((resolve) => setTimeout(resolve, config.delayMs * (attempt + 1)));
      }
    }
  } catch {
    throw new Error('Redis unavailable for Composio trigger lease; retry later');
  }
  if (!acquired) throw new Error('Composio trigger operation busy; retry later');
  const controller = new AbortController();
  let lost = false;
  let uncertain = false;
  let renewal: Promise<void> | undefined;
  const checkpoint = (): Promise<void> => {
    if (lost) return Promise.reject(new Error('Composio trigger lease lost; reconcile before retrying'));
    if (renewal) return renewal;
    renewal = (async () => {
      try {
        const result = await command(redis.eval(RENEW, 1, key, token, config.ttlMs));
        if (Number(result) !== 1) throw new Error('Lease owner changed');
      } catch {
        lost = true;
        controller.abort();
        throw new Error('Composio trigger lease lost; reconcile before retrying');
      }
    })().finally(() => { renewal = undefined; });
    return renewal;
  };
  const heartbeat = setInterval(() => { void checkpoint().catch(() => undefined); }, config.heartbeatMs);
  try {
    return await action({ checkpoint, signal: controller.signal, markUncertain: () => { uncertain = true; } });
  } finally {
    clearInterval(heartbeat);
    await renewal?.catch(() => undefined);
    // Uncertain remote mutations are never immediately retried. After expiry
    // the next owner lists provider state again before attempting any mutation.
    if (!uncertain) await command(redis.eval(RELEASE, 1, key, token)).catch(() => undefined);
  }
}
