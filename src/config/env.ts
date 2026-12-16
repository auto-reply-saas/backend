import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().min(1).default('0.0.0.0'),
  APP_URL: z.string().url().default('http://localhost:4000'),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  TEST_DATABASE_URL: z.string().optional().default(''),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  TEST_REDIS_URL: z.string().optional().default(''),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'ENCRYPTION_KEY must be a 64-character hex string (32 bytes)'),

  GROQ_API_KEY: z.string().min(1, 'GROQ_API_KEY is required'),
  GROQ_CHAT_MODEL: z.string().default('openai/gpt-oss-120b'),
  GROQ_CLASSIFIER_MODEL: z.string().default('openai/gpt-oss-20b'),
  GROQ_WHISPER_MODEL: z.string().default('whisper-large-v3-turbo'),

  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_CHAT_MODEL: z.string().default('gpt-4o-mini'),
  OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),

  COMPOSIO_API_KEY: z.string().optional().default(''),
  COMPOSIO_WEBHOOK_SECRET: z.string().optional().default(''),

  CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
  CLOUDINARY_API_KEY: z.string().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().optional().default(''),

  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().default(''),
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: z.string().default(''),
  META_APP_SECRET: z.string().default(''),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const formatted = parsed.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${formatted}`);
}

const resolvedData = { ...parsed.data };

if (resolvedData.NODE_ENV === 'test') {
  if (resolvedData.TEST_DATABASE_URL) {
    resolvedData.DATABASE_URL = resolvedData.TEST_DATABASE_URL;
    process.env.DATABASE_URL = resolvedData.TEST_DATABASE_URL;
  } else if (/(^|[._/@-])prod(uction)?([._/@-]|$)/i.test(resolvedData.DATABASE_URL)) {
    throw new Error(
      'Refusing to run tests against a production-looking DATABASE_URL. Configure TEST_DATABASE_URL for an isolated test database.',
    );
  }

  if (resolvedData.TEST_REDIS_URL) {
    resolvedData.REDIS_URL = resolvedData.TEST_REDIS_URL;
    process.env.REDIS_URL = resolvedData.TEST_REDIS_URL;
  }
}

export const env = resolvedData;
export type Env = typeof env;
