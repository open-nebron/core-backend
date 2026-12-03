import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

function makePreKeys(startId: number, count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: startId + idx,
    publicKey: crypto.randomBytes(32).toString('base64'),
  }));
}

function makeBundlePayload(deviceId: string, preKeyStart = 1, preKeyCount = 25) {
  return {
    deviceId,
    identityPublicKey: crypto.randomBytes(33).toString('base64'),
    signedPreKey: {
      id: 1,
      publicKey: crypto.randomBytes(33).toString('base64'),
      signature: crypto.randomBytes(64).toString('base64'),
    },
    oneTimePreKeys: makePreKeys(preKeyStart, preKeyCount),
    kyberPreKey: {
      id: 1,
      publicKey: crypto.randomBytes(1568).toString('base64'),
      signature: crypto.randomBytes(64).toString('base64'),
    },
    registrationId: 12345,
  };
}

describe('Keys Module E2E-1 (Key Server & Identity Registration)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userAlice = crypto.randomUUID();
  const userBob = crypto.randomUUID();

  let tokenAlice: string;
  let tokenBob: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_e2e_1_keys_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    await redisDb.getRedisClient().ping();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenAlice = await createMockAccessToken({ sub: userAlice, email: 'alice@nebron.io' });
    tokenBob = await createMockAccessToken({ sub: userBob, email: 'bob@nebron.io' });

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
      { ...baseProfile, userId: userAlice, username: 'alice_e2e', name: 'Alice', email: 'alice@nebron.io' },
      { ...baseProfile, userId: userBob, username: 'bob_e2e', name: 'Bob', email: 'bob@nebron.io' },
    ] as any);

    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    await mongoDb.getUserKeysCollection().deleteMany({});
    const redis = redisDb.getRedisClient();
    const keys = await redis.keys('ratelimit:keys_*');
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
    await client.close().catch(() => {});
  });

  it('1. Publish keys stores bundle correctly and supports idempotent republish', async () => {
    const payload = makeBundlePayload('device-web-1', 1, 25);

    const res1 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload,
    });
    expect(res1.statusCode).toBe(204);

    const stored1 = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'device-web-1',
    });
    expect(stored1).toBeTruthy();
    expect(stored1!.identityPublicKey).toBe(payload.identityPublicKey);
    expect(stored1!.signedPreKey).toEqual(payload.signedPreKey);
    expect(stored1!.kyberPreKey).toEqual(payload.kyberPreKey);
    expect(stored1!.registrationId).toBe(12345);
    expect(stored1!.oneTimePreKeys).toHaveLength(25);

    // Republish updated signedPreKey idempotently on same deviceId
    const republished = {
      ...payload,
      signedPreKey: { ...payload.signedPreKey, id: 2 },
    };
    const res2 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: republished,
    });
    expect(res2.statusCode).toBe(204);

    const count = await mongoDb.getUserKeysCollection().countDocuments({
      userId: userAlice,
      deviceId: 'device-web-1',
    });
    expect(count).toBe(1);
    const stored2 = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'device-web-1',
    });
    expect(stored2!.signedPreKey.id).toBe(2);
  });

  it('2. Supports multiple devices per user and returns all devices on GET /keys/:userId', async () => {
    const dev1 = makeBundlePayload('laptop-chrome', 1, 20);
    const dev2 = makeBundlePayload('phone-ios', 100, 15);

    const r1 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev1,
    });
    const r2 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev2,
    });
    expect(r1.statusCode).toBe(204);
    expect(r2.statusCode).toBe(204);

    const getRes = await app.inject({
      method: 'GET',
      url: `/keys/${userAlice}`,
      headers: { authorization: `Bearer ${tokenBob}` },
    });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json() as { devices: any[] };
    expect(body.devices).toHaveLength(2);
    expect(body.devices.map((d) => d.deviceId)).toEqual(['laptop-chrome', 'phone-ios']);
    expect(body.devices[0].oneTimePreKeys).toHaveLength(10); // Sliced to 10 from pool
    expect(body.devices[1].oneTimePreKeys).toHaveLength(10);
    expect(body.devices[0].kyberPreKey.id).toBe(1);
  });

  it('3. Prekey consumption removes target one-time prekey atomically from pool', async () => {
    const dev = makeBundlePayload('dev-consume', 1, 5);
    await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev,
    });

    const consumeRes = await app.inject({
      method: 'POST',
      url: `/keys/${userAlice}/dev-consume/prekey-consumed`,
      headers: { authorization: `Bearer ${tokenBob}` },
      payload: { preKeyId: 3 },
    });
    expect(consumeRes.statusCode).toBe(204);

    const doc = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'dev-consume',
    });
    expect(doc!.oneTimePreKeys.map((k) => k.id)).toEqual([1, 2, 4, 5]);
  });

  it('4. Concurrent prekey consumption race: only one succeeds, others fail cleanly', async () => {
    const dev = makeBundlePayload('dev-race', 10, 5);
    await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev,
    });

    const attempts = await Promise.all(
      Array.from({ length: 6 }, () =>
        app.inject({
          method: 'POST',
          url: `/keys/${userAlice}/dev-race/prekey-consumed`,
          headers: { authorization: `Bearer ${tokenBob}` },
          payload: { preKeyId: 12 },
        })
      )
    );

    const statusCodes = attempts.map((a) => a.statusCode);
    expect(statusCodes.filter((s) => s === 204)).toHaveLength(1);
    expect(statusCodes.filter((s) => s === 409)).toHaveLength(5);

    const doc = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'dev-race',
    });
    expect(doc!.oneTimePreKeys.map((k) => k.id)).toEqual([10, 11, 13, 14]);
  });

  it('5. Replenish adds oneTimePreKeys without overwriting existing keys', async () => {
    const dev = makeBundlePayload('dev-replenish', 1, 5);
    await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev,
    });

    const replenishRes = await app.inject({
      method: 'POST',
      url: '/keys/replenish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: {
        deviceId: 'dev-replenish',
        oneTimePreKeys: [
          dev.oneTimePreKeys[4], // duplicate id 5 should be ignored without overwriting
          ...makePreKeys(6, 10),
        ],
      },
    });
    expect(replenishRes.statusCode).toBe(204);

    const doc = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'dev-replenish',
    });
    expect(doc!.oneTimePreKeys).toHaveLength(15);
    expect(doc!.oneTimePreKeys[0].publicKey).toBe(dev.oneTimePreKeys[0].publicKey);
    expect(doc!.oneTimePreKeys[4].publicKey).toBe(dev.oneTimePreKeys[4].publicKey);
    expect(doc!.oneTimePreKeys.map((k) => k.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
  });

  it('6. Rate limit fires at 61st GET /keys/:userId request per minute per user', async () => {
    const dev = makeBundlePayload('dev-rl', 1, 5);
    await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: dev,
    });

    for (let i = 0; i < 60; i++) {
      const okRes = await app.inject({
        method: 'GET',
        url: `/keys/${userAlice}`,
        headers: { authorization: `Bearer ${tokenBob}` },
      });
      expect(okRes.statusCode).toBe(200);
    }

    const blockedRes = await app.inject({
      method: 'GET',
      url: `/keys/${userAlice}`,
      headers: { authorization: `Bearer ${tokenBob}` },
    });
    expect(blockedRes.statusCode).toBe(429);
    expect(blockedRes.json().error.code).toBe('rate_limit_exceeded');
  });

  it('7. Rejects unauthenticated requests across all key server endpoints', async () => {
    const r1 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      payload: makeBundlePayload('unauth-dev', 1, 2),
    });
    expect(r1.statusCode).toBe(401);

    const r2 = await app.inject({
      method: 'GET',
      url: `/keys/${userAlice}`,
    });
    expect(r2.statusCode).toBe(401);

    const r3 = await app.inject({
      method: 'POST',
      url: `/keys/${userAlice}/dev/prekey-consumed`,
      payload: { preKeyId: 1 },
    });
    expect(r3.statusCode).toBe(401);

    const r4 = await app.inject({
      method: 'POST',
      url: '/keys/replenish',
      payload: { deviceId: 'dev', oneTimePreKeys: makePreKeys(1, 2) },
    });
    expect(r4.statusCode).toBe(401);
  });

  it('8. Supports batch of 100 prekeys (exceeding default 32KB if large) and returns 404 on unknown device replenish', async () => {
    const bigPayload = makeBundlePayload('dev-batch-100', 1, 100);
    const res = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: bigPayload,
    });
    expect(res.statusCode).toBe(204);

    const doc = await mongoDb.getUserKeysCollection().findOne({
      userId: userAlice,
      deviceId: 'dev-batch-100',
    });
    expect(doc!.oneTimePreKeys).toHaveLength(100);

    const missingReplenish = await app.inject({
      method: 'POST',
      url: '/keys/replenish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: {
        deviceId: 'nonexistent-device',
        oneTimePreKeys: makePreKeys(1, 5),
      },
    });
    expect(missingReplenish.statusCode).toBe(404);
    expect(missingReplenish.json().error.code).toBe('key_bundle_not_found');
  });

  it('9. Emits device_added on new device publish, lists own devices, and removes device with device_removed', async () => {
    const sub = redisDb.getRedisClient().duplicate();
    const receivedEvents: any[] = [];
    await sub.subscribe(`ws:user:${userAlice}`);
    sub.on('message', (_ch, msg) => {
      try {
        receivedEvents.push(JSON.parse(msg));
      } catch {
        // ignore
      }
    });

    const pub1 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: makeBundlePayload('alice-phone', 1, 10),
    });
    expect(pub1.statusCode).toBe(204);

    // Republishing same device should not re-emit device_added
    const pub1Again = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: makeBundlePayload('alice-phone', 11, 10),
    });
    expect(pub1Again.statusCode).toBe(204);

    const pub2 = await app.inject({
      method: 'POST',
      url: '/keys/publish',
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: makeBundlePayload('alice-laptop', 21, 10),
    });
    expect(pub2.statusCode).toBe(204);

    const listOwn = await app.inject({
      method: 'GET',
      url: '/keys/me/devices',
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(listOwn.statusCode).toBe(200);
    expect(listOwn.json().devices.map((d: any) => d.deviceId)).toEqual([
      'alice-phone',
      'alice-laptop',
    ]);

    const delRes = await app.inject({
      method: 'DELETE',
      url: '/keys/devices/alice-laptop',
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(delRes.statusCode).toBe(204);

    const afterDelete = await app.inject({
      method: 'GET',
      url: `/keys/${userAlice}`,
      headers: { authorization: `Bearer ${tokenBob}` },
    });
    expect(afterDelete.statusCode).toBe(200);
    expect(afterDelete.json().devices.map((d: any) => d.deviceId)).toEqual(['alice-phone']);

    await new Promise((r) => setTimeout(r, 80));
    await sub.quit();

    const addedIds = receivedEvents
      .filter((e) => e.type === 'device_added')
      .map((e) => e.payload.deviceId);
    const removedIds = receivedEvents
      .filter((e) => e.type === 'device_removed')
      .map((e) => e.payload.deviceId);

    expect(addedIds).toEqual(['alice-phone', 'alice-laptop']);
    expect(removedIds).toEqual(['alice-laptop']);
  });
});
