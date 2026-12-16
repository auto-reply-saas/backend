import type { Server as SocketIOServer, Socket } from 'socket.io';
import { prisma } from '../config/db';
import { createLogger } from '../utils/logger';
import { inboundQueue } from '../workers/queues';
import { emitRealtimeEvent } from './socket';

const log = createLogger({ module: 'widget-gateway' });

interface WidgetSocketData {
  workspaceId: string;
  channelId: string;
  visitorId: string;
}

export function widgetVisitorRoom(workspaceId: string, visitorId: string): string {
  return `widget:${workspaceId}:${visitorId}`;
}

export function registerWidgetGateway(io: SocketIOServer): void {
  const namespace = io.of('/widget');

  namespace.use(async (socket, next) => {
    try {
      const widgetKey =
        typeof socket.handshake.auth.widgetPublicKey === 'string'
          ? socket.handshake.auth.widgetPublicKey
          : typeof socket.handshake.query.widgetKey === 'string'
            ? socket.handshake.query.widgetKey
            : '';

      const visitorId =
        typeof socket.handshake.auth.visitorId === 'string'
          ? socket.handshake.auth.visitorId
          : typeof socket.handshake.query.visitorId === 'string'
            ? socket.handshake.query.visitorId
            : '';

      if (!widgetKey || !visitorId) {
        return next(new Error('Missing widgetPublicKey or visitorId'));
      }

      const channel = await prisma.channel.findFirst({
        where: {
          widgetPublicKey: widgetKey,
          type: 'WEB_WIDGET',
          isActive: true,
        },
        select: {
          id: true,
          workspaceId: true,
        },
      });

      if (!channel) {
        return next(new Error('Invalid or inactive widget key'));
      }

      const data: WidgetSocketData = {
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        visitorId,
      };
      socket.data = data;
      return next();
    } catch (err) {
      log.warn({ err }, 'Widget socket authentication failed');
      return next(new Error('Widget authentication failed'));
    }
  });

  namespace.on('connection', async (socket: Socket) => {
    const data = socket.data as WidgetSocketData;
    await socket.join(widgetVisitorRoom(data.workspaceId, data.visitorId));

    log.debug(
      { workspaceId: data.workspaceId, visitorId: data.visitorId, socketId: socket.id },
      'Visitor connected to widget gateway',
    );

    socket.on('visitor:typing', (payload: { conversationId?: string; isTyping?: boolean }) => {
      if (!payload?.conversationId) return;
      void emitRealtimeEvent({
        namespace: '/dashboard',
        room: `workspace:${data.workspaceId}:conversation:${payload.conversationId}`,
        event: 'visitor:typing',
        data: {
          conversationId: payload.conversationId,
          visitorId: data.visitorId,
          isTyping: Boolean(payload.isTyping),
        },
      });
    });

    socket.on(
      'visitor:message',
      async (
        payload: {
          text?: string;
          visitorName?: string;
          visitorEmail?: string;
          contentType?: 'TEXT' | 'IMAGE' | 'AUDIO' | 'VIDEO' | 'DOCUMENT';
          mediaUrl?: string;
          mediaMimeType?: string;
        },
        ack?: (res: { accepted: boolean; error?: string }) => void,
      ) => {
        try {
          if (!payload?.text?.trim() && !payload?.mediaUrl) {
            ack?.({ accepted: false, error: 'Message text or mediaUrl is required' });
            return;
          }

          await inboundQueue.add('widget-socket-inbound', {
            workspaceId: data.workspaceId,
            channelId: data.channelId,
            channelType: 'WEB_WIDGET',
            provider: 'NATIVE',
            rawPayload: {
              visitorId: data.visitorId,
              visitorName: payload.visitorName,
              visitorEmail: payload.visitorEmail,
              contentType: payload.contentType ?? 'TEXT',
              text: payload.text,
              mediaUrl: payload.mediaUrl,
              mediaMimeType: payload.mediaMimeType,
            },
            receivedAt: new Date().toISOString(),
          });

          ack?.({ accepted: true });
        } catch (err) {
          log.error({ err }, 'Failed to enqueue widget socket message');
          ack?.({ accepted: false, error: 'Failed to process message' });
        }
      },
    );
  });
}

export async function emitToWidgetVisitor(
  workspaceId: string,
  visitorId: string,
  event: string,
  data: unknown,
): Promise<void> {
  await emitRealtimeEvent({
    namespace: '/widget',
    room: widgetVisitorRoom(workspaceId, visitorId),
    event,
    data,
  });
}
