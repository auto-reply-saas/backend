import Redis from 'ioredis';
import { env } from './env';
import { createLogger } from '../utils/logger';

const log = createLogger({ module: 'redis' });

export function createRedisConnection(connectionName = 'default'): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectionName,
    ...(env.NODE_ENV === 'test' && !env.TEST_REDIS_URL ? { db: 1 } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy(times) {
      const delay = Math.min(times * 200, 3000);
      return delay;
    },
  });

  client.on('connect', () => {
    log.debug({ connectionName }, 'Redis connecting');
  });

  client.on('ready', () => {
    log.info({ connectionName }, 'Redis ready');
  });

  client.on('error', (err: Error) => {
    log.error({ connectionName, err: err.message }, 'Redis error');
  });

  return client;
}

export const redis = createRedisConnection('main');

export async function disconnectRedis(clients: Redis[] = [redis]): Promise<void> {
  await Promise.allSettled(
    clients.map(async (client) => {
      if (client.status !== 'end') {
        await client.quit();
      }
    }),
  );
  log.info('Redis connections closed');
}
