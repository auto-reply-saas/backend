import { beforeEach, describe, expect, it, vi } from 'vitest';
const redis = vi.hoisted(() => ({ status: 'ready', eval: vi.fn() }));
vi.mock('../src/config/redis', () => ({ redis }));
import { takeCopilotSlot } from '../src/modules/conversations/copilot.admission';

beforeEach(() => { redis.status = 'ready'; redis.eval.mockReset(); });
describe('Copilot admission', () => {
  it('admits both scopes atomically and releases only the unique acquired token', async () => {
    redis.eval.mockResolvedValue(1);
    const a = await takeCopilotSlot('workspace', 'member');
    const b = await takeCopilotSlot('otherWorkspace', 'member');
    const one = redis.eval.mock.calls[0];
    const two = redis.eval.mock.calls[1];
    expect(one[1]).toBe(4);
    expect(one[2]).toBe(two[2]);
    expect(one[3]).not.toBe(two[3]);
    expect(one[6]).not.toBe(two[6]);
    await a(); await b();
    expect(redis.eval.mock.calls[2].slice(2)).toEqual([one[4], one[5], one[6]]);
    expect(redis.eval.mock.calls[3].slice(2)).toEqual([two[4], two[5], two[6]]);
  });

  it('rejects requests denied by the atomic limit', async () => {
    redis.eval.mockResolvedValue(0);
    await expect(takeCopilotSlot('workspace', 'member')).rejects.toMatchObject({ statusCode: 429 });
  });

  it('fails closed if Redis is unavailable', async () => {
    redis.status = 'reconnecting';
    await expect(takeCopilotSlot('workspace', 'member')).rejects.toMatchObject({ statusCode: 503 });
    expect(redis.eval).not.toHaveBeenCalled();
    redis.status = 'ready'; redis.eval.mockRejectedValue(new Error('private infrastructure error'));
    await expect(takeCopilotSlot('workspace', 'member')).rejects.toMatchObject({
      statusCode: 503, message: 'Copilot is temporarily unavailable',
    });
  });
});
