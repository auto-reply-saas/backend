import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  emitToWorkspace,
  registerDashboardGateway,
} from '../src/realtime/dashboard.gateway';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket';
import {
  emitToWidgetVisitor,
  registerWidgetGateway,
} from '../src/realtime/widget.gateway';
import { inboundQueue } from '../src/workers/queues';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
} from './setup';

function waitForConnect(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', (err) => reject(err));
  });
}

function waitForConnectError(socket: Socket): Promise<Error> {
  return new Promise((resolve, reject) => {
    socket.once('connect_error', (err) => resolve(err));
    socket.once('connect', () => reject(new Error('Expected connection to be rejected')));
  });
}

describe('Real-Time Socket.io Gateways (/dashboard & /widget)', () => {
  let app: FastifyInstance;
  let baseUrl = '';
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  let tokenA = '';
  let workspaceAId = '';
  let workspaceBId = '';
  let widgetPublicKey = '';

  beforeAll(async () => {
    app = await createTestApp();
    const io = await initSocketServer(app.server);
    registerDashboardGateway(io, app);
    registerWidgetGateway(io);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = address;

    const regA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Realtime User A',
        email: `rt-a-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Realtime Org A ${suffix}`,
      },
    });
    const bodyA = regA.json<{
      token: string;
      user: { id: string };
      workspace: { id: string };
    }>();
    tokenA = bodyA.token;
    workspaceAId = bodyA.workspace.id;
    createdUserIds.push(bodyA.user.id);
    createdWorkspaceIds.push(workspaceAId);

    const regB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Realtime User B',
        email: `rt-b-${suffix}@example.com`,
        password: 'StrongPassword123!',
        workspaceName: `Realtime Org B ${suffix}`,
      },
    });
    const bodyB = regB.json<{
      user: { id: string };
      workspace: { id: string };
    }>();
    workspaceBId = bodyB.workspace.id;
    createdUserIds.push(bodyB.user.id);
    createdWorkspaceIds.push(workspaceBId);

    const chRes = await app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${workspaceAId}/channels`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        type: 'WEB_WIDGET',
        provider: 'NATIVE',
        name: 'Realtime Widget',
      },
    });
    widgetPublicKey = chRes.json<{ channel: { widgetPublicKey: string } }>().channel.widgetPublicKey;
  });

  afterAll(async () => {
    await inboundQueue.drain(true);
    await closeSocketServer();
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('/dashboard rejects invalid/missing JWT and delivers workspace-isolated events for valid JWT', async () => {
    const badSocket = ioClient(`${baseUrl}/dashboard`, {
      auth: { token: 'invalid.jwt.token', workspaceId: workspaceAId },
      transports: ['websocket'],
      reconnection: false,
    });
    const err = await waitForConnectError(badSocket);
    expect(err.message).toContain('Authentication failed');
    badSocket.disconnect();

    const goodSocket = ioClient(`${baseUrl}/dashboard`, {
      auth: { token: tokenA, workspaceId: workspaceAId },
      transports: ['websocket'],
      reconnection: false,
    });
    await waitForConnect(goodSocket);

    const receivedEvents: Array<{ id: string }> = [];
    goodSocket.on('conversation:updated', (data: { id: string }) => {
      receivedEvents.push(data);
    });

    // Emit to Workspace B -> User A must NOT receive it
    await emitToWorkspace(workspaceBId, 'conversation:updated', { id: 'conv_b_secret' });
    // Emit to Workspace A -> User A MUST receive it
    await emitToWorkspace(workspaceAId, 'conversation:updated', { id: 'conv_a_1' });

    await new Promise((r) => setTimeout(r, 300));
    expect(receivedEvents).toEqual([{ id: 'conv_a_1' }]);

    goodSocket.disconnect();
  });

  it('/widget authenticates via widgetPublicKey, accepts visitor:message, and receives message:new', async () => {
    const badWidget = ioClient(`${baseUrl}/widget`, {
      auth: { widgetPublicKey: 'wk_invalid_key', visitorId: 'v1' },
      transports: ['websocket'],
      reconnection: false,
    });
    const err = await waitForConnectError(badWidget);
    expect(err.message).toContain('Invalid or inactive widget key');
    badWidget.disconnect();

    const visitorId = `visitor_rt_${suffix}`;
    const widgetSocket = ioClient(`${baseUrl}/widget`, {
      auth: { widgetPublicKey, visitorId },
      transports: ['websocket'],
      reconnection: false,
    });
    await waitForConnect(widgetSocket);

    const ack = await new Promise<{ accepted: boolean }>((resolve) => {
      widgetSocket.emit(
        'visitor:message',
        { text: 'Hello from widget socket!', visitorName: 'Mia' },
        (res: { accepted: boolean }) => resolve(res),
      );
    });
    expect(ack.accepted).toBe(true);

    const receivedPromise = new Promise<{ body: string }>((resolve) => {
      widgetSocket.once('message:new', (payload: { body: string }) => resolve(payload));
    });

    await emitToWidgetVisitor(workspaceAId, visitorId, 'message:new', {
      id: 'out_1',
      body: 'Hi Mia! How can we help?',
    });

    const msg = await receivedPromise;
    expect(msg.body).toBe('Hi Mia! How can we help?');

    widgetSocket.disconnect();
  });
});
