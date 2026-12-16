import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ragService } from '../src/ai/rag.service';
import { aiRouter } from '../src/ai/router';
import { prisma } from '../src/config/db';
import { env } from '../src/config/env';
import { cloudinaryService, getUploadsRootDir } from '../src/storage/cloudinary.service';
import { cleanupTestWorkspaces, makeVector1536, testMocks } from './setup';

describe('Dual AI Router & Workspace-Isolated RAG', () => {
  const createdWorkspaceIds: string[] = [];
  const suffix = crypto.randomBytes(4).toString('hex');
  let workspaceAId = '';
  let workspaceBId = '';

  beforeAll(async () => {
    const wsA = await prisma.workspace.create({
      data: { name: `RAG Clinic ${suffix}`, slug: `rag-clinic-${suffix}` },
    });
    const wsB = await prisma.workspace.create({
      data: { name: `RAG Bistro ${suffix}`, slug: `rag-bistro-${suffix}` },
    });
    workspaceAId = wsA.id;
    workspaceBId = wsB.id;
    createdWorkspaceIds.push(workspaceAId, workspaceBId);
  });

  afterAll(async () => {
    await cleanupTestWorkspaces(createdWorkspaceIds);
  });

  it('routes FAST_GROQ to Groq, SMART_OPENAI to OpenAI, and falls back to OpenAI on Groq 429', async () => {
    const groqRes = await aiRouter.complete({
      aiMode: 'FAST_GROQ',
      messages: [{ role: 'user', content: 'What are your hours?' }],
    });
    expect(groqRes.provider).toBe('GROQ');
    expect(testMocks.groqChatCreate).toHaveBeenCalledTimes(1);
    expect(testMocks.openAiChatCreate).not.toHaveBeenCalled();

    const openAiRes = await aiRouter.complete({
      aiMode: 'SMART_OPENAI',
      messages: [{ role: 'user', content: 'Analyze complex policy' }],
    });
    expect(openAiRes.provider).toBe('OPENAI');
    expect(testMocks.openAiChatCreate).toHaveBeenCalledTimes(1);

    // Simulate Groq 429 rate-limit error -> seamless fallback to OpenAI
    testMocks.groqChatCreate.mockRejectedValueOnce({
      status: 429,
      message: 'Rate limit exceeded (429)',
    });

    const fallbackRes = await aiRouter.complete({
      aiMode: 'FAST_GROQ',
      messages: [{ role: 'user', content: 'Please help me!' }],
    });
    expect(fallbackRes.provider).toBe('OPENAI');
    expect(fallbackRes.content).toContain('OpenAI response');
    expect(testMocks.openAiChatCreate).toHaveBeenCalledTimes(2);
  });

  it('retrieves pgvector KnowledgeBaseChunks strictly isolated by workspaceId', async () => {
    const docA = await prisma.knowledgeBaseDocument.create({
      data: {
        workspaceId: workspaceAId,
        title: 'Clinic Hours FAQ',
        sourceType: 'FAQ',
        status: 'READY',
        chunkCount: 1,
      },
    });
    const docB = await prisma.knowledgeBaseDocument.create({
      data: {
        workspaceId: workspaceBId,
        title: 'Bistro Secret Menu',
        sourceType: 'FAQ',
        status: 'READY',
        chunkCount: 1,
      },
    });

    const vecLiteral = `[${makeVector1536([0.9, 0.1, 0]).join(',')}]`;

    // Insert identical vectors in both workspaces to prove SQL WHERE workspaceId isolation
    await prisma.$executeRaw`
      INSERT INTO "KnowledgeBaseChunk" (
        "id", "workspaceId", "documentId", "content", "chunkIndex", "tokenCount", "embedding", "metadata", "createdAt"
      ) VALUES (
        ${`chunk_a_${suffix}`},
        ${workspaceAId},
        ${docA.id},
        ${'Clinic is open Monday to Saturday from 9 AM to 6 PM.'},
        0,
        12,
        ${vecLiteral}::vector,
        '{}'::jsonb,
        NOW()
      )
    `;

    await prisma.$executeRaw`
      INSERT INTO "KnowledgeBaseChunk" (
        "id", "workspaceId", "documentId", "content", "chunkIndex", "tokenCount", "embedding", "metadata", "createdAt"
      ) VALUES (
        ${`chunk_b_${suffix}`},
        ${workspaceBId},
        ${docB.id},
        ${'Bistro serves wood-fired pizza until 11 PM.'},
        0,
        10,
        ${vecLiteral}::vector,
        '{}'::jsonb,
        NOW()
      )
    `;

    const resultsA = await ragService.retrieveContext(workspaceAId, 'When is the clinic open?', 5);
    expect(resultsA.length).toBe(1);
    expect(resultsA[0]?.documentTitle).toBe('Clinic Hours FAQ');
    expect(resultsA[0]?.content).toContain('Clinic is open');

    const resultsB = await ragService.retrieveContext(workspaceBId, 'When do you serve pizza?', 5);
    expect(resultsB.length).toBe(1);
    expect(resultsB[0]?.documentTitle).toBe('Bistro Secret Menu');
    expect(resultsB[0]?.content).toContain('wood-fired pizza');
  });

  it('falls back to Groq for SMART_OPENAI, local 1536-dim embeddings, and local uploads when OpenAI/Cloudinary are unset', async () => {
    const prevOpenAi = env.OPENAI_API_KEY;
    const prevCloudName = env.CLOUDINARY_CLOUD_NAME;
    (env as { OPENAI_API_KEY: string }).OPENAI_API_KEY = '';
    (env as { CLOUDINARY_CLOUD_NAME: string }).CLOUDINARY_CLOUD_NAME = '';

    try {
      // 1. SMART_OPENAI routes to Groq when OPENAI_API_KEY is missing
      const res = await aiRouter.complete({
        aiMode: 'SMART_OPENAI',
        messages: [{ role: 'user', content: 'Hello from Groq-only mode!' }],
      });
      expect(res.provider).toBe('GROQ');
      expect(testMocks.openAiChatCreate).not.toHaveBeenCalled();

      // 2. Local deterministic 1536-dim embedding ingestion + pgvector retrieval without OpenAI
      const doc = await prisma.knowledgeBaseDocument.create({
        data: {
          workspaceId: workspaceAId,
          title: 'Local Embedding Dental Policy',
          sourceType: 'FAQ',
          rawContent: 'Dental checkups and teeth cleaning appointments are available every Friday morning.',
          status: 'PENDING',
        },
      });
      const inserted = await ragService.ingestDocument(workspaceAId, doc.id);
      expect(inserted).toBeGreaterThan(0);
      expect(testMocks.openAiEmbeddingsCreate).not.toHaveBeenCalled();

      const matches = await ragService.retrieveContext(
        workspaceAId,
        'Are dental checkups available on Friday?',
        5,
      );
      expect(matches.some((m) => m.documentId === doc.id)).toBe(true);

      // 3. Local disk upload fallback when Cloudinary is unset
      const uploaded = await cloudinaryService.uploadBuffer({
        workspaceId: workspaceAId,
        folderType: 'media',
        buffer: Buffer.from('hello local media'),
        mimeType: 'image/png',
        filename: 'test-image.png',
      });
      expect(uploaded.publicId.startsWith(`local:workspaces/${workspaceAId}/media/`)).toBe(true);
      expect(uploaded.secureUrl).toContain(`/uploads/workspaces/${workspaceAId}/media/`);

      const localPath = path.resolve(
        getUploadsRootDir(),
        uploaded.publicId.replace(/^local:/, ''),
      );
      const stat = await fs.stat(localPath);
      expect(stat.isFile()).toBe(true);

      await cloudinaryService.deleteAsset(uploaded.publicId, 'image');
      await fs.rm(path.join(getUploadsRootDir(), 'workspaces', workspaceAId), {
        recursive: true,
        force: true,
      });
    } finally {
      (env as { OPENAI_API_KEY: string }).OPENAI_API_KEY = prevOpenAi;
      (env as { CLOUDINARY_CLOUD_NAME: string }).CLOUDINARY_CLOUD_NAME = prevCloudName;
    }
  });
});
