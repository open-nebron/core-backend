import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { env } from '../../src/config/env.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Keys Status Endpoints (/keys/status & /internal/keys/status)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let dbName: string;

  const userWithKeys = crypto.randomUUID();
  const userWithoutKeys = crypto.randomUUID();
  let tokenUser: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_keys_status_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;

    await redisDb.getRedisClient().ping();
    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);
    tokenUser = await createMockAccessToken({ sub: userWithKeys, email: 'k@nebron.io' });

    const now = new Date();
    await mongoDb.getProfilesCollection().insertOne({
      userId: userWithKeys,
      username: 'k_status_user',
      name: 'Key User',
      email: 'k@nebron.io',
      language: 'en',
      theme: 'system',
      createdAt: now,
      updatedAt: now,
    } as any);

    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    await mongoDb.getUserKeysCollection().deleteMany({});
  });

  afterAll(async () => {
    await app.close();
    await client.db(dbName).dropDatabase();
    await mongoDb.closeMongo();
  });

  it('returns boolean key availability per userId on both authenticated and internal endpoints', async () => {
    await mongoDb.getUserKeysCollection().insertOne({
      userId: userWithKeys,
      deviceId: 'dev-1',
      identityPublicKey: crypto.randomBytes(33).toString('base64'),
      signedPreKey: {
        id: 1,
        publicKey: crypto.randomBytes(33).toString('base64'),
        signature: crypto.randomBytes(64).toString('base64'),
      },
      oneTimePreKeys: [{ id: 1, publicKey: crypto.randomBytes(32).toString('base64') }],
      kyberPreKey: {
        id: 1,
        publicKey: crypto.randomBytes(1568).toString('base64'),
        signature: crypto.randomBytes(64).toString('base64'),
      },
      registrationId: 1001,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const authRes = await app.inject({
      method: 'POST',
      url: '/keys/status',
      headers: { authorization: `Bearer ${tokenUser}` },
      payload: { userIds: [userWithKeys, userWithoutKeys] },
    });
    expect(authRes.statusCode).toBe(200);
    expect(authRes.json().status).toEqual({
      [userWithKeys]: true,
      [userWithoutKeys]: false,
    });

    const internalRes = await app.inject({
      method: 'POST',
      url: '/internal/keys/status',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { userIds: [userWithKeys, userWithoutKeys] },
    });
    expect(internalRes.statusCode).toBe(200);
    expect(internalRes.json().status).toEqual({
      [userWithKeys]: true,
      [userWithoutKeys]: false,
    });
  });
});
