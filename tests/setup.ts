import { afterAll, beforeEach, vi } from 'vitest';
import { env } from '../src/config/env';

const mocks = vi.hoisted(() => {
  const groqChatCreate = vi.fn();
  const groqAudioCreate = vi.fn();
  const openAiChatCreate = vi.fn();
  const openAiEmbeddingsCreate = vi.fn();
  const cloudinaryUploadStream = vi.fn();
  const cloudinaryDestroy = vi.fn();
  const composioToolsExecute = vi.fn();
  const composioToolsGetRaw = vi.fn();
  const composioToolsGetRawBySlug = vi.fn();
  const composioTriggersVerifyWebhook = vi.fn();
  const composioTriggersListActive = vi.fn();
  const composioTriggersCreate = vi.fn();
  const composioTriggersEnable = vi.fn();
  const composioTriggersDisable = vi.fn();
  const composioConnectedAccountsGet = vi.fn();
  const composioConnectedAccountsList = vi.fn();

  return {
    groqChatCreate,
    groqAudioCreate,
    openAiChatCreate,
    openAiEmbeddingsCreate,
    cloudinaryUploadStream,
    cloudinaryDestroy,
    composioToolsExecute,
    composioToolsGetRaw,
    composioToolsGetRawBySlug,
    composioTriggersVerifyWebhook,
    composioTriggersListActive,
    composioTriggersCreate,
    composioTriggersEnable,
    composioTriggersDisable,
    composioConnectedAccountsGet,
    composioConnectedAccountsList,
  };
});

vi.mock('groq-sdk', () => {
  class MockGroq {
    public chat = {
      completions: {
        create: mocks.groqChatCreate,
      },
    };
    public audio = {
      transcriptions: {
        create: mocks.groqAudioCreate,
      },
    };
  }

  return {
    default: MockGroq,
    toFile: vi.fn(async (buf: Buffer, name: string) => ({ buf, name })),
  };
});

vi.mock('openai', () => {
  class MockOpenAI {
    public chat = {
      completions: {
        create: mocks.openAiChatCreate,
      },
    };
    public embeddings = {
      create: mocks.openAiEmbeddingsCreate,
    };
  }

  return {
    default: MockOpenAI,
  };
});

vi.mock('cloudinary', () => ({
  v2: {
    config: vi.fn(),
    uploader: {
      upload_stream: mocks.cloudinaryUploadStream,
      destroy: mocks.cloudinaryDestroy,
    },
  },
}));

vi.mock('@composio/core', () => {
  class MockComposio {
    public tools = {
      execute: mocks.composioToolsExecute,
      getRawComposioTools: mocks.composioToolsGetRaw,
      getRawComposioToolBySlug: mocks.composioToolsGetRawBySlug,
    };
    public triggers = {
      verifyWebhook: mocks.composioTriggersVerifyWebhook,
      listActive: mocks.composioTriggersListActive,
      create: mocks.composioTriggersCreate,
      enable: mocks.composioTriggersEnable,
      disable: mocks.composioTriggersDisable,
    };
    public connectedAccounts = {
      get: mocks.composioConnectedAccountsGet,
      list: mocks.composioConnectedAccountsList,
    };
  }

  return {
    Composio: MockComposio,
  };
});

export const testMocks = mocks;

export function makeVector1536(head: number[]): number[] {
  const vec = new Array<number>(1536).fill(0);
  for (let i = 0; i < head.length && i < 1536; i += 1) {
    vec[i] = head[i] ?? 0;
  }
  return vec;
}

export function resetDefaultMocks(): void {
  (env as { OPENAI_API_KEY: string }).OPENAI_API_KEY = 'sk-test-mock-key';
  mocks.groqChatCreate.mockReset().mockResolvedValue({
    choices: [
      {
        message: { content: 'Hello! How can I help you today?', tool_calls: [] },
        finish_reason: 'stop',
      },
    ],
  });

  mocks.groqAudioCreate.mockReset().mockResolvedValue({
    text: 'Transcribed customer voice note',
  });

  mocks.openAiChatCreate.mockReset().mockResolvedValue({
    choices: [
      {
        message: { content: 'OpenAI response: Happy to help!', tool_calls: [] },
        finish_reason: 'stop',
      },
    ],
  });

  mocks.openAiEmbeddingsCreate.mockReset().mockImplementation(async (params: { input: string | string[] }) => {
    const inputs = Array.isArray(params.input) ? params.input : [params.input];
    return {
      data: inputs.map((_, index) => ({
        index,
        embedding: makeVector1536([0.9, 0.1, 0]),
      })),
    };
  });

  mocks.cloudinaryUploadStream.mockReset().mockImplementation(
    (_opts: unknown, cb: (err: Error | null, res: Record<string, unknown>) => void) => {
      const chunks: Buffer[] = [];
      return {
        end: (buf: Buffer) => {
          chunks.push(buf);
          cb(null, {
            secure_url: 'https://res.cloudinary.com/demo/image/upload/v1/workspaces/test/sample.png',
            public_id: 'workspaces/test/sample',
            bytes: buf.length,
            format: 'png',
          });
        },
      };
    },
  );

  mocks.cloudinaryDestroy.mockReset().mockResolvedValue({ result: 'ok' });

  mocks.composioToolsExecute.mockReset().mockResolvedValue({
    successful: true,
    data: { id: 'composio_msg_123' },
  });

  mocks.composioToolsGetRaw.mockReset().mockResolvedValue([]);
  mocks.composioToolsGetRawBySlug.mockReset().mockResolvedValue(null);

  mocks.composioTriggersVerifyWebhook.mockReset().mockResolvedValue({
    version: 'V3',
    payload: { triggerSlug: 'WHATSAPP_NEW_MESSAGE' },
  });

  mocks.composioTriggersListActive.mockReset().mockResolvedValue({ items: [] });
  mocks.composioTriggersCreate.mockReset().mockResolvedValue({ triggerId: 'trg_default_1' });
  mocks.composioTriggersEnable.mockReset().mockResolvedValue({ status: 'success' });
  mocks.composioTriggersDisable.mockReset().mockResolvedValue({ status: 'success' });
  mocks.composioConnectedAccountsGet.mockReset().mockResolvedValue(null);
  mocks.composioConnectedAccountsList.mockReset().mockResolvedValue({ items: [] });
}

beforeEach(() => {
  resetDefaultMocks();
});

import type { FastifyInstance } from 'fastify';
import { prisma } from '../src/config/db';
import { buildServer } from '../src/server';
import { BULLMQ_PREFIX } from '../src/workers/queues';

if (env.NODE_ENV !== 'test' || BULLMQ_PREFIX !== 'bull-test') {
  throw new Error('Test suite must run with isolated NODE_ENV=test and bull-test queue prefix');
}

export async function createTestApp(): Promise<FastifyInstance> {
  const app = await buildServer();
  await app.ready();
  return app;
}

export function generateTestJwt(
  app: FastifyInstance,
  payload: { userId: string; email: string },
): string {
  return app.jwt.sign(payload);
}

export async function cleanupTestWorkspaces(workspaceIds: string[]): Promise<void> {
  const ids = workspaceIds.filter(Boolean);
  if (ids.length === 0) return;

  await prisma.workspace.deleteMany({
    where: { id: { in: ids } },
  });
}

export async function cleanupTestUsers(userIds: string[]): Promise<void> {
  const ids = userIds.filter(Boolean);
  if (ids.length === 0) return;

  await prisma.user.deleteMany({
    where: { id: { in: ids } },
  });
}

afterAll(async () => {
  await prisma.$disconnect();
});
