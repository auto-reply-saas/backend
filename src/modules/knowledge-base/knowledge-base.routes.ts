import type { FastifyInstance } from 'fastify';
import { ragService } from '../../ai/rag.service';
import { BadRequestError, ValidationError } from '../../utils/errors';
import {
  authenticate,
  requireWorkspaceMember,
  requireWorkspaceRole,
} from '../auth/auth.middleware';
import {
  createTextKnowledgeSchema,
  searchKnowledgeSchema,
} from './knowledge-base.schemas';
import { knowledgeBaseService } from './knowledge-base.service';

export async function knowledgeBaseRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('preHandler', authenticate);
  fastify.addHook('preHandler', requireWorkspaceMember);

  fastify.get('/:workspaceId/knowledge-base', async (request, reply) => {
    const documents = await knowledgeBaseService.list(request.workspaceMember!.workspaceId);
    return reply.send({ documents });
  });

  fastify.get<{ Params: { workspaceId: string; documentId: string } }>(
    '/:workspaceId/knowledge-base/:documentId',
    async (request, reply) => {
      const document = await knowledgeBaseService.getById(
        request.workspaceMember!.workspaceId,
        request.params.documentId,
      );
      return reply.send({ document });
    },
  );

  fastify.post(
    '/:workspaceId/knowledge-base/text',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const parsed = createTextKnowledgeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid knowledge document payload', parsed.error.flatten());
      }
      const document = await knowledgeBaseService.ingestText(
        request.workspaceMember!.workspaceId,
        parsed.data,
      );
      return reply.code(202).send({ document });
    },
  );

  fastify.post(
    '/:workspaceId/knowledge-base/upload',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      const file = await request.file();
      if (!file) {
        throw new BadRequestError('PDF file upload is required');
      }

      const buffer = await file.toBuffer();
      const fields = file.fields as Record<string, { value?: string } | undefined>;
      const title = fields.title?.value?.trim() || file.filename;

      const document = await knowledgeBaseService.ingestPdfUpload({
        workspaceId: request.workspaceMember!.workspaceId,
        title,
        buffer,
        filename: file.filename,
        mimeType: file.mimetype,
      });

      return reply.code(202).send({ document });
    },
  );

  fastify.post('/:workspaceId/knowledge-base/search', async (request, reply) => {
    const parsed = searchKnowledgeSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid search payload', parsed.error.flatten());
    }
    const results = await ragService.retrieveContext(
      request.workspaceMember!.workspaceId,
      parsed.data.query,
      parsed.data.topK,
    );
    return reply.send({ results });
  });

  fastify.delete<{ Params: { workspaceId: string; documentId: string } }>(
    '/:workspaceId/knowledge-base/:documentId',
    { preHandler: [requireWorkspaceRole(['OWNER', 'ADMIN'])] },
    async (request, reply) => {
      await knowledgeBaseService.remove(
        request.workspaceMember!.workspaceId,
        request.params.documentId,
      );
      return reply.code(204).send();
    },
  );
}
