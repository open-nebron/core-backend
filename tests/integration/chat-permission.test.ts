import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { env } from '../../src/config/env.js';
import { getRedisClient } from '../../src/db/redis.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Internal Chat Permission (B2-3)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userPrivate = crypto.randomUUID();
  const userFollowedByPrivate = crypto.randomUUID();
  const userStranger = crypto.randomUUID();
  const userPublic = crypto.randomUUID();

  let tokenPrivate: string;
  let tokenStranger: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_b2_3_chat_perm_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);
    tokenPrivate = await createMockAccessToken({ sub: userPrivate, email: 'priv@nebron.io' });
    tokenStranger = await createMockAccessToken({ sub: userStranger, email: 'stranger@nebron.io' });

    const now = new Date();
    const base = {
      dateOfBirth: null,
      about: null,
      bio: null,
      language: 'en',
      theme: 'system' as const,
      privacy: mongoDb.DEFAULT_PRIVACY,
      avatarKey: null,
      bannerKey: null,
      followerCount: 0,
      followingCount: 0,
      postCount: 0,
      verified: false,
      verifiedAt: null,
      verifiedBy: null,
      verificationCategory: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('profiles').insertMany([
      { ...base, userId: userPrivate, username: 'priv_dm', name: 'Priv', isPrivate: true },
      { ...base, userId: userFollowedByPrivate, username: 'foll_dm', name: 'Foll', isPrivate: false },
      { ...base, userId: userStranger, username: 'stranger_dm', name: 'Stranger', isPrivate: false },
      { ...base, userId: userPublic, username: 'pub_dm', name: 'Pub', isPrivate: false },
    ]);

    await db.collection('follows').insertOne({
      followerId: userPrivate,
      followingId: userFollowedByPrivate,
      createdAt: now,
    });

    app = await buildApp();
  });

  afterAll(async () => {
    try {
      const redis = getRedisClient();
      const keys = await redis.keys(`chat-perm:*`);
      if (keys.length > 0) await redis.del(...keys);
    } catch {
      // Ignore
    }
    if (app) await app.close();
    if (db) await db.dropDatabase();
    if (client) await client.close();
  });

  it('enforces x-internal-token (rejects missing token or user JWT)', async () => {
    const res1 = await app.inject({
      method: 'GET',
      url: `/users/${userPrivate}/chat-permission?requesterId=${userStranger}`,
    });
    expect(res1.statusCode).toBe(403);

    const res2 = await app.inject({
      method: 'GET',
      url: `/users/${userPrivate}/chat-permission?requesterId=${userStranger}`,
      headers: { authorization: `Bearer ${tokenStranger}` },
    });
    expect(res2.statusCode).toBe(403);
  });

  it('allows DM to public user, self, and when private user follows requester', async () => {
    const [pubRes, selfRes, follRes] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/users/${userPublic}/chat-permission?requesterId=${userStranger}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      }),
      app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/chat-permission?requesterId=${userPrivate}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      }),
      app.inject({
        method: 'GET',
        url: `/users/${userPrivate}/chat-permission?requesterId=${userFollowedByPrivate}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      }),
    ]);

    expect(pubRes.statusCode).toBe(200);
    expect(pubRes.json()).toEqual({ allowed: true, reason: null });
    expect(selfRes.json()).toEqual({ allowed: true, reason: null });
    expect(follRes.json()).toEqual({ allowed: true, reason: null });
  });

  it('denies DM to private user when target does not follow requester', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/users/${userPrivate}/chat-permission?requesterId=${userStranger}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      allowed: false,
      reason: 'private_account_no_mutual_follow',
    });
  });

  it('caches permission in Redis and invalidates on privacy_changed', async () => {
    const cacheKey = `chat-perm:${userStranger}:${userPrivate}`;
    const cachedRaw = await getRedisClient().get(cacheKey);
    expect(cachedRaw).not.toBeNull();

    // User goes public via PATCH /me -> cache should be invalidated
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPrivate}` },
      payload: { isPrivate: false },
    });
    expect(patchRes.statusCode).toBe(200);

    const afterCache = await getRedisClient().get(cacheKey);
    expect(afterCache).toBeNull();

    const permAfter = await app.inject({
      method: 'GET',
      url: `/users/${userPrivate}/chat-permission?requesterId=${userStranger}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(permAfter.json()).toEqual({ allowed: true, reason: null });
  });
});
