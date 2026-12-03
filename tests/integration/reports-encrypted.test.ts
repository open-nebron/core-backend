import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { getRedisClient } from '../../src/db/redis.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';
import { env } from '../../src/config/env.js';

describe('Admin Moderation for Encrypted Messages (E2E-3)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;
  let mockChatServer: http.Server;
  let originalChatUrl: string;

  const adminId = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const encryptedMsgId = 'a1b2c3d4-0000-1000-8000-000000000001';

  let tokenAdmin: string;
  let tokenUserA: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_reports_e2e_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;
    getRedisClient();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenAdmin = await createMockAccessToken({ sub: adminId, email: 'admin@nebron.io' });
    tokenUserA = await createMockAccessToken({ sub: userA, email: 'alice@nebron.io' });

    await db.collection('profiles').insertMany([
      {
        userId: adminId,
        username: 'modadmin',
        name: 'Mod Admin',
        email: 'admin@nebron.io',
        isAdmin: true,
        isBanned: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        userId: userA,
        username: 'alice_e2e',
        name: 'Alice',
        email: 'alice@nebron.io',
        isAdmin: false,
        isBanned: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        userId: userB,
        username: 'bob_e2e',
        name: 'Bob',
        email: 'bob@nebron.io',
        isAdmin: false,
        isBanned: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    mockChatServer = http.createServer((req, res) => {
      if (
        req.method === 'GET' &&
        req.url === `/internal/conversations/${convId}/messages/${encryptedMsgId}`
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              id: encryptedMsgId,
              conversationId: convId,
              senderId: userB,
              body: null,
              encrypted: true,
              envelope: {
                type: 3,
                ciphertext: 'SENSITIVE_CIPHERTEXT_SHOULD_NOT_LEAK_TO_ADMIN',
                senderDeviceId: 'dev-b',
              },
              createdAt: '2026-12-03T15:00:00.000Z',
              deleted: false,
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockChatServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockChatServer.address() as { port: number };
    originalChatUrl = env.CHAT_SERVICE_URL;
    (env as { CHAT_SERVICE_URL: string }).CHAT_SERVICE_URL = `http://127.0.0.1:${addr.port}`;

    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    (env as { CHAT_SERVICE_URL: string }).CHAT_SERVICE_URL = originalChatUrl;
    await new Promise<void>((resolve) => mockChatServer.close(() => resolve()));
    await app.close();
    await client.db(dbName).dropDatabase();
    await mongoDb.closeMongo();
  });

  it('admin sees [encrypted] placeholder and metadata for reported encrypted message without ciphertext envelope', async () => {
    const reportRes = await app.inject({
      method: 'POST',
      url: '/reports',
      headers: { authorization: `Bearer ${tokenUserA}` },
      payload: {
        targetType: 'message',
        targetId: `${convId}:${encryptedMsgId}`,
        reason: 'harassment',
        details: 'Reported encrypted DM',
      },
    });
    expect(reportRes.statusCode).toBe(201);
    const { reportId } = reportRes.json();

    const adminDetailRes = await app.inject({
      method: 'GET',
      url: `/admin/reports/${reportId}`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(adminDetailRes.statusCode).toBe(200);
    const { report } = adminDetailRes.json();

    expect(report.target.encrypted).toBe(true);
    expect(report.target.placeholder).toBe('[encrypted]');
    expect(report.target.body).toBe('[Encrypted message — content not available to server]');
    expect(report.target.senderId).toBe(userB);
    expect(report.target.conversationId).toBe(convId);
    expect(report.target.createdAt).toBe('2026-12-03T15:00:00.000Z');
    expect(report.target.envelope).toBeUndefined();
  });
});
