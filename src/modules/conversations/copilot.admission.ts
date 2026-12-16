import { createHash, randomUUID } from 'node:crypto';
import { redis } from '../../config/redis';
import { boundedOperation } from '../../utils/composio-trigger-lease';
import { AppError, RateLimitError } from '../../utils/errors';

// Both scopes are admitted atomically. Redis time keeps leases consistent
// across servers, and expired leases recover without an application restart.
const ACQUIRE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
for i = 3, 4 do redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now) end
if tonumber(redis.call('GET', KEYS[1]) or '0') >= 8 or
   tonumber(redis.call('GET', KEYS[2]) or '0') >= 40 or
   redis.call('ZCARD', KEYS[3]) >= 1 or redis.call('ZCARD', KEYS[4]) >= 3 then return 0 end
for i = 1, 2 do
  if redis.call('INCR', KEYS[i]) == 1 then redis.call('PEXPIRE', KEYS[i], 60000) end
end
for i = 3, 4 do
  redis.call('ZADD', KEYS[i], now + 60000, ARGV[1])
  redis.call('PEXPIRE', KEYS[i], 60000)
end
return 1
`;
const RELEASE = "return redis.call('ZREM', KEYS[1], ARGV[1]) + redis.call('ZREM', KEYS[2], ARGV[1])";
const prefix = 'copilot:{admission-v1}:';
const digest = (id: string) => createHash('sha256').update(id).digest('hex');

export async function takeCopilotSlot(workspaceId: string, userId: string): Promise<() => Promise<void>> {
  if (redis.status !== 'ready') throw new AppError('Copilot is temporarily unavailable', 503, 'COPILOT_UNAVAILABLE');
  const actor = digest(userId);
  const workspace = digest(workspaceId);
  const token = randomUUID();
  const locks = [prefix + 'active:user:' + actor, prefix + 'active:workspace:' + workspace];
  const acquired = await boundedOperation(redis.eval(ACQUIRE, 4,
    prefix + 'rate:user:' + actor, prefix + 'rate:workspace:' + workspace, ...locks, token),
    600, 'Copilot admission timeout').catch(() => {
    throw new AppError('Copilot is temporarily unavailable', 503, 'COPILOT_UNAVAILABLE');
  });
  if (Number(acquired) === 0) throw new RateLimitError('Too many Copilot requests; try again shortly');
  if (Number(acquired) !== 1) throw new AppError('Copilot is temporarily unavailable', 503, 'COPILOT_UNAVAILABLE');
  return async () => {
    if (redis.status !== 'ready') return;
    await boundedOperation(redis.eval(RELEASE, 2, ...locks, token), 600, 'Copilot release timeout').catch(() => undefined);
  };
}
