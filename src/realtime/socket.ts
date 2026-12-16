import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type Redis from 'ioredis';
import { env } from '../config/env';
import { createRedisConnection } from '../config/redis';
import { createLogger } from '../utils/logger';

const log = createLogger({ module: 'socket' });
const REALTIME_PUBSUB_CHANNEL = 'omnichannel:realtime:events';

export interface RealtimeDispatchPayload {
  namespace: '/dashboard' | '/widget';
  room: string;
  event: string;
  data: unknown;
}

let ioInstance: SocketIOServer | null = null;
let pubClient: Redis | null = null;
let subClient: Redis | null = null;
let workerBridgePub: Redis | null = null;
let serverBridgeSub: Redis | null = null;

export function getIO(): SocketIOServer | null {
  return ioInstance;
}

export async function initSocketServer(httpServer: HttpServer): Promise<SocketIOServer> {
  if (ioInstance) {
    return ioInstance;
  }

  const corsOrigins = env.CORS_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: corsOrigins.length > 0 ? corsOrigins : '*',
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  pubClient = createRedisConnection('socket-adapter-pub');
  subClient = createRedisConnection('socket-adapter-sub');
  io.adapter(createAdapter(pubClient, subClient));

  serverBridgeSub = createRedisConnection('socket-worker-bridge-sub');
  await serverBridgeSub.subscribe(REALTIME_PUBSUB_CHANNEL);
  serverBridgeSub.on('message', (channel, message) => {
    if (channel !== REALTIME_PUBSUB_CHANNEL) {
      return;
    }
    try {
      const payload = JSON.parse(message) as RealtimeDispatchPayload;
      io.of(payload.namespace).to(payload.room).emit(payload.event, payload.data);
    } catch (err) {
      log.error({ err }, 'Failed to parse worker realtime dispatch message');
    }
  });

  ioInstance = io;
  log.info('Socket.io server initialized with Redis adapter');
  return io;
}

export async function emitRealtimeEvent(payload: RealtimeDispatchPayload): Promise<void> {
  if (ioInstance) {
    ioInstance.of(payload.namespace).to(payload.room).emit(payload.event, payload.data);
    return;
  }

  if (!workerBridgePub) {
    workerBridgePub = createRedisConnection('socket-worker-bridge-pub');
  }

  await workerBridgePub.publish(REALTIME_PUBSUB_CHANNEL, JSON.stringify(payload));
}

export async function closeSocketServer(): Promise<void> {
  if (ioInstance) {
    await new Promise<void>((resolve) => {
      ioInstance?.close(() => resolve());
    });
    ioInstance = null;
  }

  const clients = [pubClient, subClient, workerBridgePub, serverBridgeSub].filter(
    (c): c is Redis => c !== null,
  );
  await Promise.allSettled(clients.map((c) => c.quit()));

  pubClient = null;
  subClient = null;
  workerBridgePub = null;
  serverBridgeSub = null;
  log.info('Socket.io server and Redis clients closed');
}
