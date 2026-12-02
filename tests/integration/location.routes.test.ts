import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { cleanupExpiredLiveShares } from '../../src/jobs/location-cleanup.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Location Sharing & Profile Map (V6-5)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userAlice = crypto.randomUUID();
  const userBob = crypto.randomUUID();
  const userOutsider = crypto.randomUUID();
  const userBlocked = crypto.randomUUID();
  const convId = crypto.randomUUID();

  let tokenAlice: string;
  let tokenBob: string;
  let tokenOutsider: string;
  let tokenBlocked: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_v6_5_location_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    await redisDb.getRedisClient().ping();
    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenAlice = await createMockAccessToken({ sub: userAlice, email: 'alice@nebron.io' });
    tokenBob = await createMockAccessToken({ sub: userBob, email: 'bob@nebron.io' });
    tokenOutsider = await createMockAccessToken({ sub: userOutsider, email: 'outsider@nebron.io' });
    tokenBlocked = await createMockAccessToken({ sub: userBlocked, email: 'blocked@nebron.io' });

    const now = new Date();
    const baseProfile = {
      dateOfBirth: null,
      about: null,
      bio: null,
      language: 'en',
      theme: 'system' as const,
      avatarKey: null,
      bannerKey: null,
      createdAt: now,
      updatedAt: now,
    };

    await mongoDb.getProfilesCollection().insertMany([
      { ...baseProfile, userId: userAlice, username: 'alice_loc', name: 'Alice', isPrivate: false },
      { ...baseProfile, userId: userBob, username: 'bob_priv', name: 'Bob', isPrivate: true },
      { ...baseProfile, userId: userOutsider, username: 'outsider_loc', name: 'Outsider', isPrivate: false },
      { ...baseProfile, userId: userBlocked, username: 'blocked_loc', name: 'Blocked', isPrivate: false },
    ] as any);

    await db.collection('relationships').insertOne({
      fromUserId: userAlice,
      toUserId: userBlocked,
      blocked: true,
      createdAt: now,
      updatedAt: now,
    });

    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    const redis = redisDb.getRedisClient();
    const keys = await redis.keys('ratelimit:location*');
    if (keys.length > 0) await redis.del(...keys);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
    await client.close().catch(() => {});
  });

  function stubChatInternal(members: string[] = [userAlice, userBob]) {
    let seq = 0;
    const createdMessages: Array<{ kind: string; body: string; senderId: string }> = [];

    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/internal/conversations/') && urlStr.endsWith('/check-member')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        const ok = members.includes(parsed.userId);
        return new Response(JSON.stringify({ isMember: ok, canSend: ok }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/internal/conversations/') && urlStr.endsWith('/location-message')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        createdMessages.push(parsed);
        seq++;
        return new Response(
          JSON.stringify({
            data: {
              id: `00000000-0000-1000-8000-00000000000${seq}`,
              conversationId: convId,
              kind: parsed.kind,
              body: parsed.body,
            },
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response('{}', { status: 404 });
    });

    return { createdMessages };
  }

  it('1. Sets opt-in profile location, rounds coords to 3 decimals (~100m), and hides on DELETE', async () => {
    const setRes = await app.inject({
      method: 'POST',
      url: '/location/profile',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: {
        lat: 37.774929,
        lng: -122.419418,
        city: 'San Francisco',
        country: 'United States',
      },
    });

    expect(setRes.statusCode).toBe(200);
    const body = setRes.json().location;
    expect(body.lat).toBe(37.775);
    expect(body.lng).toBe(-122.419);
    expect(body.city).toBe('San Francisco');
    expect(body.country).toBe('United States');
    expect(body.visible).toBe(true);

    // Public read returns rounded coords
    const pubGet = await app.inject({
      method: 'GET',
      url: `/location/profile/${userAlice}`,
    });
    expect(pubGet.statusCode).toBe(200);
    expect(pubGet.json().lat).toBe(37.775);
    expect(pubGet.json().lng).toBe(-122.419);

    // Blocked user cannot read Alice's profile location
    const blockedGet = await app.inject({
      method: 'GET',
      url: `/location/profile/${userAlice}`,
      headers: { Authorization: `Bearer ${tokenBlocked}` },
    });
    expect(blockedGet.statusCode).toBe(404);

    // Delete hides location
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/location/profile',
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    expect(delRes.statusCode).toBe(204);

    const afterDelGet = await app.inject({
      method: 'GET',
      url: `/location/profile/${userAlice}`,
    });
    expect(afterDelGet.statusCode).toBe(404);
  });

  it('2. Respects private account rules for profile location', async () => {
    const setRes = await app.inject({
      method: 'POST',
      url: '/location/profile',
      headers: { Authorization: `Bearer ${tokenBob}` },
      payload: { lat: 48.856614, lng: 2.352222, city: 'Paris', country: 'France' },
    });
    expect(setRes.statusCode).toBe(200);

    // Unauthenticated or non-follower gets 403
    const outsiderRes = await app.inject({
      method: 'GET',
      url: `/location/profile/${userBob}`,
      headers: { Authorization: `Bearer ${tokenOutsider}` },
    });
    expect(outsiderRes.statusCode).toBe(403);

    // Once Alice follows Bob, Alice gets 200
    await mongoDb.getFollowsCollection().insertOne({
      followerId: userAlice,
      followingId: userBob,
      createdAt: new Date(),
    } as any);

    const followerRes = await app.inject({
      method: 'GET',
      url: `/location/profile/${userBob}`,
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    expect(followerRes.statusCode).toBe(200);
    expect(followerRes.json().lat).toBe(48.857);
    expect(followerRes.json().lng).toBe(2.352);
  });

  it('3. Shares static location in conversation and rejects non-members', async () => {
    const { createdMessages } = stubChatInternal([userAlice, userBob]);

    const outsiderShare = await app.inject({
      method: 'POST',
      url: '/location/share-static',
      headers: { Authorization: `Bearer ${tokenOutsider}` },
      payload: { conversationId: convId, lat: 40.7128, lng: -74.006, accuracy: 25 },
    });
    expect(outsiderShare.statusCode).toBe(403);

    const okShare = await app.inject({
      method: 'POST',
      url: '/location/share-static',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { conversationId: convId, lat: 40.71289, lng: -74.00604, accuracy: 30 },
    });
    expect(okShare.statusCode).toBe(201);
    const json = okShare.json();
    expect(json.lat).toBe(40.713);
    expect(json.lng).toBe(-74.006);
    expect(json.messageId).toBeTruthy();
    expect(createdMessages).toHaveLength(1);
    expect(createdMessages[0].kind).toBe('location_static');
    expect(JSON.parse(createdMessages[0].body)).toEqual({ shareId: json.shareId });

    // Member Bob can fetch share
    const bobGet = await app.inject({
      method: 'GET',
      url: `/location/share/${json.shareId}`,
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    expect(bobGet.statusCode).toBe(200);
    expect(bobGet.json().isLive).toBe(false);
    expect(bobGet.json().lat).toBe(40.713);

    // Outsider cannot fetch share
    const outGet = await app.inject({
      method: 'GET',
      url: `/location/share/${json.shareId}`,
      headers: { Authorization: `Bearer ${tokenOutsider}` },
    });
    expect(outGet.statusCode).toBe(403);
  });

  it('4. Creates live share, streams updates, rejects non-owners, and stops immediately', async () => {
    const { createdMessages } = stubChatInternal([userAlice, userBob]);

    // Invalid duration rejected
    const badDur = await app.inject({
      method: 'POST',
      url: '/location/share-live',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { conversationId: convId, lat: 51.5074, lng: -0.1278, durationMinutes: 30 },
    });
    expect(badDur.statusCode).toBe(400);

    const createRes = await app.inject({
      method: 'POST',
      url: '/location/share-live',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: {
        conversationId: convId,
        lat: 51.507412,
        lng: -0.127891,
        accuracy: 15,
        durationMinutes: 60,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.lat).toBe(51.507);
    expect(created.lng).toBe(-0.128);
    expect(createdMessages[0].kind).toBe('location_live');

    // Non-owner cannot PATCH
    const bobPatch = await app.inject({
      method: 'PATCH',
      url: `/location/share-live/${created.shareId}`,
      headers: { Authorization: `Bearer ${tokenBob}` },
      payload: { lat: 51.51, lng: -0.13, accuracy: 20 },
    });
    expect(bobPatch.statusCode).toBe(403);

    // Owner PATCH updates rounded coordinates and writes Redis stream event
    const redis = redisDb.getRedisClient();
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/location/share-live/${created.shareId}`,
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { lat: 51.512345, lng: -0.131999, accuracy: 12 },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().lat).toBe(51.512);
    expect(patchRes.json().lng).toBe(-0.132);

    const streamEntries = await redis.xrevrange('nebron.events', '+', '-', 'COUNT', 5);
    const hasUpdateEvent = streamEntries.some(
      ([, fields]) =>
        fields[1] === 'core.location.live_updated' &&
        fields[3]?.includes(created.shareId)
    );
    expect(hasUpdateEvent).toBe(true);

    // Stop sharing immediately
    const stopRes = await app.inject({
      method: 'DELETE',
      url: `/location/share-live/${created.shareId}`,
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    expect(stopRes.statusCode).toBe(204);

    // Subsequent PATCH & GET return 410
    const afterStopPatch = await app.inject({
      method: 'PATCH',
      url: `/location/share-live/${created.shareId}`,
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { lat: 51.513, lng: -0.133, accuracy: 10 },
    });
    expect(afterStopPatch.statusCode).toBe(410);

    const afterStopGet = await app.inject({
      method: 'GET',
      url: `/location/share/${created.shareId}`,
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    expect(afterStopGet.statusCode).toBe(410);
  });

  it('5. Rejects expired live share updates & past-grace GETs, and cleanup job auto-stops expired shares', async () => {
    stubChatInternal([userAlice, userBob]);

    const res = await app.inject({
      method: 'POST',
      url: '/location/share-live',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { conversationId: convId, lat: 35.6762, lng: 139.6503, durationMinutes: 15 },
    });
    expect(res.statusCode).toBe(201);
    const { shareId } = res.json();

    // Force liveUntil into the past (120s ago, past 60s grace)
    const expiredAt = new Date(Date.now() - 120_000);
    const docsCol = mongoDb.getLocationSharesCollection();
    const { ObjectId } = await import('mongodb');
    await docsCol.updateOne({ _id: new ObjectId(shareId) }, { $set: { liveUntil: expiredAt } });

    const expiredPatch = await app.inject({
      method: 'PATCH',
      url: `/location/share-live/${shareId}`,
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { lat: 35.677, lng: 139.651, accuracy: 15 },
    });
    expect(expiredPatch.statusCode).toBe(410);

    const expiredGet = await app.inject({
      method: 'GET',
      url: `/location/share/${shareId}`,
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    expect(expiredGet.statusCode).toBe(410);

    // Cleanup job sets revoked=true
    const cleaned = await cleanupExpiredLiveShares();
    expect(cleaned.updatedCount).toBeGreaterThanOrEqual(1);
    const doc = await docsCol.findOne({ _id: new ObjectId(shareId) });
    expect(doc?.revoked).toBe(true);
  });

  it('6. Enforces rate limits on /location/profile (10/min) and /location/share-live (10/min)', async () => {
    stubChatInternal([userAlice, userBob]);

    for (let i = 0; i < 10; i++) {
      const ok = await app.inject({
        method: 'POST',
        url: '/location/profile',
        headers: { Authorization: `Bearer ${tokenAlice}` },
        payload: { lat: 10 + i * 0.001, lng: 20 + i * 0.001 },
      });
      expect(ok.statusCode).toBe(200);
    }

    const limitedProf = await app.inject({
      method: 'POST',
      url: '/location/profile',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { lat: 11, lng: 21 },
    });
    expect(limitedProf.statusCode).toBe(429);

    for (let i = 0; i < 10; i++) {
      const ok = await app.inject({
        method: 'POST',
        url: '/location/share-live',
        headers: { Authorization: `Bearer ${tokenAlice}` },
        payload: { conversationId: convId, lat: 12, lng: 22, durationMinutes: 15 },
      });
      expect(ok.statusCode).toBe(201);
    }

    const limitedLive = await app.inject({
      method: 'POST',
      url: '/location/share-live',
      headers: { Authorization: `Bearer ${tokenAlice}` },
      payload: { conversationId: convId, lat: 12, lng: 22, durationMinutes: 15 },
    });
    expect(limitedLive.statusCode).toBe(429);
  });
});
