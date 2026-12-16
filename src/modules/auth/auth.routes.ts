import type { FastifyInstance } from 'fastify';
import { ValidationError } from '../../utils/errors';
import { authenticate } from './auth.middleware';
import { loginSchema, registerSchema } from './auth.schemas';
import { authService } from './auth.service';

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post('/register', async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid registration payload', parsed.error.flatten());
    }

    const result = await authService.register(parsed.data);
    const token = fastify.jwt.sign({
      userId: result.user.id,
      email: result.user.email,
    });

    return reply.code(201).send({
      token,
      user: result.user,
      workspace: result.workspace,
      role: result.membership.role,
    });
  });

  fastify.post('/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid login payload', parsed.error.flatten());
    }

    const result = await authService.login(parsed.data);
    const token = fastify.jwt.sign({
      userId: result.user.id,
      email: result.user.email,
    });

    return reply.send({
      token,
      ...result,
    });
  });

  fastify.get('/me', { preHandler: [authenticate] }, async (request, reply) => {
    const profile = await authService.getProfile(request.user.userId);
    return reply.send({ user: profile });
  });
}
