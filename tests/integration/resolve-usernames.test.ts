import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { env } from '../../src/config/env.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Internal Username Resolution (B1-3)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userAlice = crypto.randomUUID();
  const userBob = crypto.randomUUID();
  let tokenAlice: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_b1_3_resolve_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);
    tokenAlice = await createMockAccessToken({ sub: userAlice, email: 'alice@nebron.io' });

    const now = new Date();
    await db.collection('profiles').insertMany([
      {
        userId: userAlice,
        username: 'alice',
        name: 'Alice',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        privacy: mongoDb.DEFAULT_PRIVACY,
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userBob,
        username: 'bob_dev',
        name: 'Bob',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        privacy: mongoDb.DEFAULT_PRIVACY,
        verified: true,
        verifiedAt: now,
        verifiedBy: 'admin',
        verificationCategory: 'creator',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    app = await buildApp();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.dropDatabase();
    if (client) await client.close();
  });

  it('rejects requests without valid x-internal-token (even with user JWT)', async () => {
    const resNoHeader = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      payload: { usernames: ['alice'] },
    });
    expect(resNoHeader.statusCode).toBe(403);

    const resJwtOnly = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { usernames: ['alice'] },
    });
    expect(resJwtOnly.statusCode).toBe(403);
  });

  it('resolves known usernames case-insensitively and returns null for unknowns', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { usernames: ['Alice', 'BOB_DEV', 'nobody_here'] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      alice: userAlice,
      bob_dev: userBob,
      nobody_here: null,
    });
  });

  it('enforces 1-50 items constraint on usernames array', async () => {
    const resEmpty = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { usernames: [] },
    });
    expect(resEmpty.statusCode).toBe(400);

    const tooMany = Array.from({ length: 51 }, (_, i) => `user_${i}`);
    const resTooMany = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { usernames: tooMany },
    });
    expect(resTooMany.statusCode).toBe(400);
  });

  it('deduplicates repeated usernames in a single batch', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/users/resolve-usernames',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { usernames: ['alice', 'ALICE', 'alice'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ alice: userAlice });
  });
});
