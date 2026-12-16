import fs from 'node:fs';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { connectDatabase, disconnectDatabase, prisma } from './config/db';
import { env } from './config/env';
import { disconnectRedis, redis } from './config/redis';
import { authRoutes } from './modules/auth/auth.routes';
import { channelRoutes } from './modules/channels/channels.routes';
import { contactRoutes } from './modules/contacts/contacts.routes';
import { conversationRoutes } from './modules/conversations/conversations.routes';
import { knowledgeBaseRoutes } from './modules/knowledge-base/knowledge-base.routes';
import { messageRoutes } from './modules/messages/messages.routes';
import { ticketRoutes } from './modules/tickets/tickets.routes';
import { webhookRoutes } from './modules/webhooks/webhooks.routes';
import { workspaceRoutes } from './modules/workspaces/workspaces.routes';
import { registerDashboardGateway } from './realtime/dashboard.gateway';
import { closeSocketServer, initSocketServer } from './realtime/socket';
import { registerWidgetGateway } from './realtime/widget.gateway';
import { AppError, toAppError } from './utils/errors';
import { logger } from './utils/logger';
import { getUploadsRootDir } from './storage/cloudinary.service';
import { closeQueues } from './workers/queues';

export async function buildServer() {
  const fastify = Fastify({
    logger: {
      level: env.LOG_LEVEL,
    },
    trustProxy: true,
  });

  const corsOrigins = env.CORS_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  await fastify.register(helmet, {
    contentSecurityPolicy: false,
  });

  await fastify.register(cors, {
    origin: corsOrigins.length > 0 ? corsOrigins : true,
    credentials: true,
  });

  await fastify.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
    redis,
  });

  await fastify.register(jwt, {
    secret: env.JWT_SECRET,
    sign: {
      expiresIn: env.JWT_EXPIRES_IN,
    },
  });

  await fastify.register(multipart, {
    limits: {
      fileSize: 25 * 1024 * 1024, // 25 MB max for chat media & KB PDFs
      files: 1,
    },
  });

  const uploadsRoot = getUploadsRootDir();
  fs.mkdirSync(uploadsRoot, { recursive: true });
  await fastify.register(fastifyStatic, {
    root: uploadsRoot,
    prefix: '/uploads/',
    decorateReply: false,
  });

  fastify.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(422).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          details: error.flatten(),
        },
      });
    }

    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      });
    }

    // Handle Fastify built-in validation / rate-limit errors with statusCode
    const fastifyErr = error as { statusCode?: number; code?: string; message: string };
    if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
      return reply.code(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? 'REQUEST_ERROR',
          message: fastifyErr.message,
        },
      });
    }

    const normalized = toAppError(error);
    logger.error({ err: error }, 'Unhandled server error');
    return reply.code(500).send({
      error: {
        code: normalized.code,
        message:
          env.NODE_ENV === 'production'
            ? 'Internal server error'
            : normalized.message,
      },
    });
  });

  fastify.get('/health', async (_request, reply) => {
    const [dbOk, redisPong] = await Promise.all([
      prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false),
      redis.ping().then((res) => res === 'PONG').catch(() => false),
    ]);

    const status = dbOk && redisPong ? 200 : 503;
    return reply.code(status).send({
      status: status === 200 ? 'ok' : 'degraded',
      services: {
        postgres: dbOk ? 'up' : 'down',
        redis: redisPong ? 'up' : 'down',
      },
      timestamp: new Date().toISOString(),
    });
  });

  await fastify.register(authRoutes, { prefix: '/api/v1/auth' });
  await fastify.register(workspaceRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(channelRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(contactRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(conversationRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(messageRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(ticketRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(knowledgeBaseRoutes, { prefix: '/api/v1/workspaces' });
  await fastify.register(webhookRoutes, { prefix: '/webhooks' });

  return fastify;
}

async function bootstrap(): Promise<void> {
  await connectDatabase();

  const fastify = await buildServer();
  const io = await initSocketServer(fastify.server);
  registerDashboardGateway(io, fastify);
  registerWidgetGateway(io);

  await fastify.listen({ port: env.PORT, host: env.HOST });
  logger.info({ port: env.PORT, host: env.HOST }, 'API & Socket.io server listening');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down API server gracefully');
    await fastify.close();
    await closeSocketServer();
    await closeQueues();
    await disconnectRedis();
    await disconnectDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (require.main === module) {
  bootstrap().catch((err) => {
    logger.fatal({ err }, 'Fatal error during server startup');
    process.exit(1);
  });
}
