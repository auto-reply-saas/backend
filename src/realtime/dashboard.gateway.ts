import type { FastifyInstance } from 'fastify';
import type { Server as SocketIOServer, Socket } from 'socket.io';
import { prisma } from '../config/db';
import { createLogger } from '../utils/logger';
import { emitRealtimeEvent } from './socket';

const log = createLogger({ module: 'dashboard-gateway' });

interface DashboardJwtPayload {
  userId: string;
  email: string;
}

interface DashboardSocketData {
  userId: string;
  workspaceId: string;
  memberId: string;
  role: string;
}

export function workspaceRoom(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

export function conversationRoom(workspaceId: string, conversationId: string): string {
  return `workspace:${workspaceId}:conversation:${conversationId}`;
}

export function registerDashboardGateway(io: SocketIOServer, fastify: FastifyInstance): void {
  const namespace = io.of('/dashboard');

  namespace.use(async (socket, next) => {
    try {
      const authToken =
        (typeof socket.handshake.auth.token === 'string' && socket.handshake.auth.token) ||
        (typeof socket.handshake.headers.authorization === 'string' &&
          socket.handshake.headers.authorization.replace(/^Bearer\s+/i, ''));

      const workspaceId =
        typeof socket.handshake.auth.workspaceId === 'string'
          ? socket.handshake.auth.workspaceId
          : typeof socket.handshake.query.workspaceId === 'string'
            ? socket.handshake.query.workspaceId
            : '';

      if (!authToken || !workspaceId) {
        return next(new Error('Missing auth token or workspaceId'));
      }

      const decoded = fastify.jwt.verify<DashboardJwtPayload>(authToken);
      const membership = await prisma.workspaceMember.findUnique({
        where: {
          workspaceId_userId: {
            workspaceId,
            userId: decoded.userId,
          },
        },
      });

      if (!membership) {
        return next(new Error('Unauthorized for requested workspace'));
      }

      const data: DashboardSocketData = {
        userId: decoded.userId,
        workspaceId,
        memberId: membership.id,
        role: membership.role,
      };
      socket.data = data;
      return next();
    } catch (err) {
      log.warn({ err }, 'Dashboard socket authentication failed');
      return next(new Error('Authentication failed'));
    }
  });

  namespace.on('connection', async (socket: Socket) => {
    const data = socket.data as DashboardSocketData;
    await socket.join(workspaceRoom(data.workspaceId));

    await prisma.workspaceMember.update({
      where: { id: data.memberId },
      data: { isOnline: true },
    });

    log.info(
      { workspaceId: data.workspaceId, userId: data.userId, socketId: socket.id },
      'Agent connected to dashboard gateway',
    );

    socket.on('conversation:join', async (payload: { conversationId?: string }) => {
      if (!payload?.conversationId) return;
      const conv = await prisma.conversation.findFirst({
        where: { id: payload.conversationId, workspaceId: data.workspaceId },
        select: { id: true },
      });
      if (conv) {
        await socket.join(conversationRoom(data.workspaceId, conv.id));
      }
    });

    socket.on('conversation:leave', async (payload: { conversationId?: string }) => {
      if (!payload?.conversationId) return;
      await socket.leave(conversationRoom(data.workspaceId, payload.conversationId));
    });

    socket.on('agent:typing', (payload: { conversationId?: string; isTyping?: boolean }) => {
      if (!payload?.conversationId) return;
      socket
        .to(conversationRoom(data.workspaceId, payload.conversationId))
        .emit('agent:typing', {
          conversationId: payload.conversationId,
          memberId: data.memberId,
          isTyping: Boolean(payload.isTyping),
        });
    });

    socket.on('disconnect', async () => {
      await prisma.workspaceMember
        .update({
          where: { id: data.memberId },
          data: { isOnline: false },
        })
        .catch(() => undefined);

      log.debug(
        { workspaceId: data.workspaceId, userId: data.userId, socketId: socket.id },
        'Agent disconnected from dashboard gateway',
      );
    });
  });
}

export async function emitToWorkspace(
  workspaceId: string,
  event: string,
  data: unknown,
): Promise<void> {
  await emitRealtimeEvent({
    namespace: '/dashboard',
    room: workspaceRoom(workspaceId),
    event,
    data,
  });
}

export async function emitToConversation(
  workspaceId: string,
  conversationId: string,
  event: string,
  data: unknown,
): Promise<void> {
  await emitRealtimeEvent({
    namespace: '/dashboard',
    room: conversationRoom(workspaceId, conversationId),
    event,
    data,
  });
}
