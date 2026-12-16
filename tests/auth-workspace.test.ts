import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/config/db';
import {
  cleanupTestUsers,
  cleanupTestWorkspaces,
  createTestApp,
} from './setup';

describe('Auth & Multi-Tenant Workspaces', () => {
  let app: FastifyInstance;
  const createdWorkspaceIds: string[] = [];
  const createdUserIds: string[] = [];

  const suffix = crypto.randomBytes(4).toString('hex');
  const userAEmail = `owner-a-${suffix}@example.com`;
  const userBEmail = `owner-b-${suffix}@example.com`;
  const password = 'StrongPassword123!';

  let tokenA = '';
  let workspaceAId = '';
  let tokenB = '';
  let workspaceBId = '';

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await cleanupTestWorkspaces(createdWorkspaceIds);
    await cleanupTestUsers(createdUserIds);
    await app.close();
  });

  it('POST /api/v1/auth/register creates User + Workspace + OWNER membership', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Alice Owner',
        email: userAEmail,
        password,
        workspaceName: `Clinic Alpha ${suffix}`,
        businessType: 'Clinic',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json<{
      token: string;
      user: { id: string; email: string; name: string };
      workspace: { id: string; name: string; aiMode: string };
      role: string;
    }>();

    expect(body.token).toBeTruthy();
    expect(body.user.email).toBe(userAEmail);
    expect(body.role).toBe('OWNER');
    expect(body.workspace.aiMode).toBe('FAST_GROQ');

    tokenA = body.token;
    workspaceAId = body.workspace.id;
    createdUserIds.push(body.user.id);
    createdWorkspaceIds.push(body.workspace.id);

    const membership = await prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: workspaceAId,
          userId: body.user.id,
        },
      },
    });
    expect(membership?.role).toBe('OWNER');
  });

  it('POST /api/v1/auth/login & GET /api/v1/auth/me authenticate valid users and reject invalid passwords', async () => {
    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: userAEmail, password: 'WrongPassword!' },
    });
    expect(badLogin.statusCode).toBe(401);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: userAEmail, password },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginBody = loginRes.json<{ token: string; workspaces: Array<{ id: string }> }>();
    expect(loginBody.token).toBeTruthy();
    expect(loginBody.workspaces.some((w) => w.id === workspaceAId)).toBe(true);

    const unauthMe = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    expect(unauthMe.statusCode).toBe(401);

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json<{ user: { email: string } }>().user.email).toBe(userAEmail);
  });

  it('PATCH /api/v1/workspaces/:workspaceId updates aiMode, aiSystemPrompt, and handoffThreshold', async () => {
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceAId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        aiMode: 'SMART_OPENAI',
        aiSystemPrompt: 'Always greet clinic patients warmly.',
        handoffThreshold: 0.8,
      },
    });

    expect(patchRes.statusCode).toBe(200);
    const updated = patchRes.json<{
      workspace: { aiMode: string; aiSystemPrompt: string; handoffThreshold: number };
    }>().workspace;

    expect(updated.aiMode).toBe('SMART_OPENAI');
    expect(updated.aiSystemPrompt).toBe('Always greet clinic patients warmly.');
    expect(updated.handoffThreshold).toBe(0.8);

    const revertRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceAId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { aiMode: 'FAST_GROQ' },
    });
    expect(revertRes.statusCode).toBe(200);
    expect(revertRes.json<{ workspace: { aiMode: string } }>().workspace.aiMode).toBe('FAST_GROQ');
  });

  it('enforces strict multi-tenant isolation so User A cannot access User B workspace', async () => {
    const regB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        name: 'Bob Owner',
        email: userBEmail,
        password,
        workspaceName: `Restaurant Beta ${suffix}`,
        businessType: 'Restaurant',
      },
    });
    expect(regB.statusCode).toBe(201);
    const bodyB = regB.json<{
      token: string;
      user: { id: string };
      workspace: { id: string };
    }>();
    tokenB = bodyB.token;
    workspaceBId = bodyB.workspace.id;
    createdUserIds.push(bodyB.user.id);
    createdWorkspaceIds.push(workspaceBId);

    const getOther = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceBId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(getOther.statusCode).toBe(403);

    const patchOther = await app.inject({
      method: 'PATCH',
      url: `/api/v1/workspaces/${workspaceBId}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'Hacked Workspace' },
    });
    expect(patchOther.statusCode).toBe(403);

    const listOtherConversations = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceBId}/conversations`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listOtherConversations.statusCode).toBe(403);

    const getOwnB = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${workspaceBId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(getOwnB.statusCode).toBe(200);
  });
});
