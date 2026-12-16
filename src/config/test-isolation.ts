interface IsolationInputs {
  DATABASE_URL: string;
  REDIS_URL: string;
  TEST_DATABASE_URL: string;
  TEST_REDIS_URL: string;
}
const postgresOptions = new Set([
  'schema', 'sslmode', 'sslcert', 'sslidentity', 'sslpassword', 'sslaccept',
  'channel_binding', 'connection_limit', 'connect_timeout', 'pool_timeout',
  'socket_timeout', 'statement_cache_size', 'application_name', 'pgbouncer',
]);
const loopback = new Set(['127.0.0.1', '[::1]']);

function endpoint(raw: string, label: string, protocols: string[]): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error(label + ' must be a valid connection URL.'); }
  if (!protocols.includes(url.protocol) || !url.hostname || url.hash) {
    throw new Error(label + ' must specify a single TCP endpoint without a fragment.');
  }
  return url;
}

function database(raw: string, label: string) {
  const url = endpoint(raw, label, ['postgres:', 'postgresql:']);
  let name: string;
  try { name = decodeURIComponent(url.pathname.slice(1)); }
  catch { throw new Error(label + ' must specify a valid explicit database name.'); }
  if (!name.trim() || /[\/\\\x00-\x1f\x7f]/.test(name)) {
    throw new Error(label + ' must specify a valid explicit database name.');
  }
  for (const key of url.searchParams.keys()) {
    if (!postgresOptions.has(key)) throw new Error(label + ' has an unsupported connection option.');
  }
  return { host: url.hostname.toLowerCase(), port: url.port || '5432',
    name: name.normalize('NFKC').toLowerCase(),
    pooled: url.searchParams.getAll('pgbouncer').some((value) => value !== 'false') };
}

function redisEndpoint(raw: string, label: string) {
  const url = endpoint(raw, label, ['redis:', 'rediss:']);
  if (url.search || (url.pathname && url.pathname !== '/' && !/^\/(?:0|[1-9]\d*)$/.test(url.pathname))) {
    throw new Error(label + ' must use a TCP URL without routing options.');
  }
  return { host: url.hostname.toLowerCase(), port: url.port || '6379' };
}

export function resolveIsolatedTestConnections(input: IsolationInputs) {
  if (!input.TEST_DATABASE_URL.trim()) throw new Error('TEST_DATABASE_URL is required for integration tests.');
  if (!input.TEST_REDIS_URL.trim()) throw new Error('TEST_REDIS_URL is required for integration tests.');
  const appDb = database(input.DATABASE_URL, 'DATABASE_URL');
  const testDb = database(input.TEST_DATABASE_URL, 'TEST_DATABASE_URL');
  if (appDb.name === testDb.name || appDb.port === testDb.port) {
    throw new Error('TEST_DATABASE_URL may target the application database. Use a different database name and dedicated local port.');
  }
  if (!loopback.has(testDb.host) || testDb.pooled) {
    throw new Error('TEST_DATABASE_URL must target direct, dedicated loopback PostgreSQL without a pooler.');
  }
  const appRedis = redisEndpoint(input.REDIS_URL, 'REDIS_URL');
  const testRedis = redisEndpoint(input.TEST_REDIS_URL, 'TEST_REDIS_URL');
  if (!loopback.has(testRedis.host) || appRedis.port === testRedis.port) {
    throw new Error('TEST_REDIS_URL must target a dedicated loopback Redis port. A different logical DB does not isolate Pub/Sub.');
  }
  return { DATABASE_URL: input.TEST_DATABASE_URL, REDIS_URL: input.TEST_REDIS_URL };
}
