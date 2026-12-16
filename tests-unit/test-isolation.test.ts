import { describe, expect, it } from 'vitest';
import { resolveIsolatedTestConnections as resolve } from '../src/config/test-isolation';

const env = {
  DATABASE_URL: 'postgresql://app:app@db.example.test:5432/production_app?schema=public',
  REDIS_URL: 'redis://redis.example.test:6379/0',
  TEST_DATABASE_URL: 'postgresql://test:test@127.0.0.1:55432/ai_reply_test?schema=public',
  TEST_REDIS_URL: 'redis://127.0.0.1:56379/1',
};
describe('integration service isolation', () => {
  it('selects only explicitly configured dedicated test endpoints', () => {
    expect(resolve(env)).toEqual({ DATABASE_URL: env.TEST_DATABASE_URL, REDIS_URL: env.TEST_REDIS_URL });
  });
  it.each([
    [{ TEST_DATABASE_URL: '' }, /TEST_DATABASE_URL is required/],
    [{ TEST_REDIS_URL: '' }, /TEST_REDIS_URL is required/],
    [{ TEST_DATABASE_URL: 'postgresql://another@127.0.0.1:55432/%70roduction_app?schema=other' }, /application database/],
    [{ TEST_DATABASE_URL: 'postgresql://test@127.0.0.1:5432/ai_reply_test' }, /application database/],
    [{ TEST_DATABASE_URL: 'postgresql://test@db.example.test:55432/ai_reply_test' }, /loopback/],
    [{ TEST_DATABASE_URL: env.TEST_DATABASE_URL + '&pgbouncer=true' }, /without a pooler/],
    [{ TEST_DATABASE_URL: env.TEST_DATABASE_URL + '&host=app' }, /unsupported/],
    [{ TEST_REDIS_URL: 'redis://127.0.0.1:6379/15' }, /dedicated loopback/],
    [{ TEST_REDIS_URL: 'redis://redis.example.test:56379/1' }, /dedicated loopback/],
    [{ TEST_REDIS_URL: env.TEST_REDIS_URL + '?db=0' }, /without routing options/],
  ] as const)('rejects unsafe configuration %#', (override, error) => {
    expect(() => resolve({ ...env, ...override })).toThrow(error);
  });
});
