import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/db';
import { cloudinaryService } from '../../storage/cloudinary.service';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { kbIngestQueue } from '../../workers/queues';
import type { CreateTextKnowledgeInput } from './knowledge-base.schemas';

export class KnowledgeBaseService {
  public async list(workspaceId: string) {
    return prisma.knowledgeBaseDocument.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        workspaceId: true,
        title: true,
        sourceType: true,
        fileUrl: true,
        status: true,
        errorMessage: true,
        chunkCount: true,
        metadata: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  public async getById(workspaceId: string, documentId: string) {
    const doc = await prisma.knowledgeBaseDocument.findFirst({
      where: { id: documentId, workspaceId },
    });
    if (!doc) {
      throw new NotFoundError('Knowledge base document');
    }
    return doc;
  }

  public async ingestText(workspaceId: string, input: CreateTextKnowledgeInput) {
    const doc = await prisma.knowledgeBaseDocument.create({
      data: {
        workspaceId,
        title: input.title,
        sourceType: input.sourceType,
        rawContent: input.content,
        status: 'PENDING',
        metadata: input.metadata as Prisma.InputJsonValue,
      },
    });

    await kbIngestQueue.add('ingest-text-kb', {
      workspaceId,
      documentId: doc.id,
    });

    return doc;
  }

  public async ingestPdfUpload(params: {
    workspaceId: string;
    title: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
  }) {
    if (!params.mimeType.includes('pdf') && !params.filename.toLowerCase().endsWith('.pdf')) {
      throw new BadRequestError('Only PDF files are supported for document upload');
    }

    const uploaded = await cloudinaryService.uploadBuffer({
      workspaceId: params.workspaceId,
      folderType: 'kb',
      buffer: params.buffer,
      mimeType: 'application/pdf',
      filename: params.filename,
    });

    const doc = await prisma.knowledgeBaseDocument.create({
      data: {
        workspaceId: params.workspaceId,
        title: params.title || params.filename,
        sourceType: 'PDF',
        fileUrl: uploaded.secureUrl,
        filePublicId: uploaded.publicId,
        status: 'PENDING',
        metadata: {
          filename: params.filename,
          bytes: uploaded.bytes,
        },
      },
    });

    await kbIngestQueue.add('ingest-pdf-kb', {
      workspaceId: params.workspaceId,
      documentId: doc.id,
    });

    return doc;
  }

  public async remove(workspaceId: string, documentId: string) {
    const doc = await prisma.knowledgeBaseDocument.findFirst({
      where: { id: documentId, workspaceId },
    });

    if (!doc) {
      throw new NotFoundError('Knowledge base document');
    }

    if (doc.filePublicId) {
      await cloudinaryService.deleteAsset(doc.filePublicId, 'raw').catch(() => undefined);
    }

    await prisma.knowledgeBaseDocument.delete({
      where: { id: documentId },
    });
  }
}

export const knowledgeBaseService = new KnowledgeBaseService();
