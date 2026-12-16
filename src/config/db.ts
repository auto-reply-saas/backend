import { PrismaClient } from '@prisma/client';
import { env } from './env';
import { logger } from '../utils/logger';

function isTransientConnectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  const msg = (err as { message?: string }).message ?? '';
  return (
    code === 'P1001' ||
    code === 'P1017' ||
    msg.includes("Can't reach database server") ||
    msg.includes('Server has closed the connection') ||
    msg.includes('Connection terminated unexpectedly')
  );
}

function createPrismaClient() {
  const base = new PrismaClient({
    datasourceUrl: env.DATABASE_URL,
    log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

  // Automatically retry once on transient Neon serverless wake-up / idle pooler drops
  return base.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          try {
            return await query(args);
          } catch (err) {
            if (isTransientConnectionError(err)) {
              logger.warn('Transient Neon DB connection drop; retrying query...');
              await new Promise((resolve) => setTimeout(resolve, 600));
              return await query(args);
            }
            throw err;
          }
        },
      },
    },
  });
}

type ExtendedPrismaClient = ReturnType<typeof createPrismaClient>;

const globalForPrisma = globalThis as unknown as {
  prisma?: ExtendedPrismaClient;
};

export const prisma: ExtendedPrismaClient =
  env.NODE_ENV === 'test' ? createPrismaClient() : globalForPrisma.prisma ?? createPrismaClient();

if (env.NODE_ENV === 'development') {
  globalForPrisma.prisma = prisma;
}

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  await prisma.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS vector;');
  logger.info('PostgreSQL connected and pgvector extension verified');
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  logger.info('PostgreSQL disconnected');
}
