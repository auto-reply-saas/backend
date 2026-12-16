import crypto from 'node:crypto';
import pdfParse from 'pdf-parse';
import { prisma } from '../config/db';
import { cloudinaryService } from '../storage/cloudinary.service';
import { createLogger } from '../utils/logger';
import { aiRouter } from './router';

const log = createLogger({ module: 'rag-service' });

export interface RetrievedChunk {
  id: string;
  documentId: string;
  documentTitle: string;
  content: string;
  similarity: number;
}

function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}

export function chunkText(
  text: string,
  chunkSizeChars = 1200,
  overlapChars = 200,
): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return [];

  const chunks: string[] = [];
  let start = 0;

  while (start < cleaned.length) {
    let end = Math.min(start + chunkSizeChars, cleaned.length);
    if (end < cleaned.length) {
      const lastParagraph = cleaned.lastIndexOf('\n\n', end);
      const lastSentence = cleaned.lastIndexOf('. ', end);
      const splitPoint = Math.max(lastParagraph, lastSentence);
      if (splitPoint > start + chunkSizeChars * 0.5) {
        end = splitPoint + 1;
      }
    }

    const slice = cleaned.slice(start, end).trim();
    if (slice.length > 0) {
      chunks.push(slice);
    }

    if (end >= cleaned.length) break;
    start = Math.max(0, end - overlapChars);
  }

  return chunks;
}

export class RagService {
  public async extractPdfTextFromUrl(fileUrl: string): Promise<string> {
    const response = await fetch(fileUrl);
    if (!response.ok) {
      throw new Error(`Failed to download PDF from storage: HTTP ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const parsed = await pdfParse(Buffer.from(arrayBuffer));
    return parsed.text;
  }

  public async ingestDocument(workspaceId: string, documentId: string): Promise<number> {
    const doc = await prisma.knowledgeBaseDocument.findFirst({
      where: { id: documentId, workspaceId },
    });

    if (!doc) {
      throw new Error(`KnowledgeBaseDocument ${documentId} not found in workspace ${workspaceId}`);
    }

    await prisma.knowledgeBaseDocument.update({
      where: { id: doc.id },
      data: { status: 'PROCESSING', errorMessage: null },
    });

    try {
      let rawText = doc.rawContent ?? '';
      if (doc.sourceType === 'PDF') {
        if (doc.filePublicId?.startsWith('local:')) {
          const pdfBuffer = await cloudinaryService.readLocalAsset(doc.filePublicId);
          const parsed = await pdfParse(pdfBuffer);
          rawText = parsed.text;
        } else if (doc.fileUrl) {
          rawText = await this.extractPdfTextFromUrl(doc.fileUrl);
        }
      }

      const chunks = chunkText(rawText);
      if (chunks.length === 0) {
        throw new Error('No extractable text found in document');
      }

      // Clear any previous chunks for idempotency on job retries
      await prisma.knowledgeBaseChunk.deleteMany({
        where: { documentId: doc.id, workspaceId },
      });

      const BATCH_SIZE = 32;
      let totalInserted = 0;

      for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
        const batch = chunks.slice(i, i + BATCH_SIZE);
        const embeddings = await aiRouter.embedTextsBatch(batch);

        for (let j = 0; j < batch.length; j += 1) {
          const chunkContent = batch[j];
          const embedding = embeddings[j];
          if (!chunkContent || !embedding) continue;

          const chunkId = crypto.randomUUID();
          const chunkIndex = i + j;
          const tokenEstimate = Math.ceil(chunkContent.length / 4);
          const vectorLiteral = formatVectorLiteral(embedding);

          await prisma.$executeRaw`
            INSERT INTO "KnowledgeBaseChunk" (
              "id", "workspaceId", "documentId", "content", "chunkIndex", "tokenCount", "embedding", "metadata", "createdAt"
            ) VALUES (
              ${chunkId},
              ${workspaceId},
              ${doc.id},
              ${chunkContent},
              ${chunkIndex},
              ${tokenEstimate},
              ${vectorLiteral}::vector,
              '{}'::jsonb,
              NOW()
            )
          `;
          totalInserted += 1;
        }
      }

      await prisma.knowledgeBaseDocument.update({
        where: { id: doc.id },
        data: {
          status: 'READY',
          chunkCount: totalInserted,
          errorMessage: null,
        },
      });

      log.info(
        { workspaceId, documentId: doc.id, chunks: totalInserted },
        'Knowledge base document ingested into pgvector',
      );
      return totalInserted;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown ingestion error';
      await prisma.knowledgeBaseDocument.update({
        where: { id: doc.id },
        data: {
          status: 'FAILED',
          errorMessage,
        },
      });
      throw err;
    }
  }

  public async retrieveContext(
    workspaceId: string,
    query: string,
    topK = 5,
    signal?: AbortSignal,
  ): Promise<RetrievedChunk[]> {
    signal?.throwIfAborted();
    const queryEmbedding = await aiRouter.embedText(query, signal);
    signal?.throwIfAborted();
    if (queryEmbedding.length === 0) {
      return [];
    }

    const vectorLiteral = formatVectorLiteral(queryEmbedding);

    const rows = await prisma.$queryRaw<
      Array<{
        id: string;
        documentId: string;
        documentTitle: string;
        content: string;
        similarity: number;
      }>
    >`
      SELECT
        c."id",
        c."documentId",
        d."title" AS "documentTitle",
        c."content",
        1 - (c."embedding" <=> ${vectorLiteral}::vector) AS "similarity"
      FROM "KnowledgeBaseChunk" c
      INNER JOIN "KnowledgeBaseDocument" d ON d."id" = c."documentId"
      WHERE c."workspaceId" = ${workspaceId}
        AND d."workspaceId" = ${workspaceId}
        AND d."status" = 'READY'
        AND c."embedding" IS NOT NULL
      ORDER BY c."embedding" <=> ${vectorLiteral}::vector ASC
      LIMIT ${topK}
    `;

    return rows.filter((row) => Number(row.similarity) > 0.25);
  }
}

export const ragService = new RagService();
