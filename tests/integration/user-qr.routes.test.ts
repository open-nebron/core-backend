import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { getWebPublicUrl } from '../../src/config/env.js';
import { getOrCreateTestAuthKeys } from '../mocks/jwt.mock.js';

function decodeQrPng(buffer: Buffer): { data: string; width: number; height: number } {
  const png = PNG.sync.read(buffer);
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  if (!decoded) {
    throw new Error('Failed to decode QR PNG buffer');
  }
  return {
    data: decoded.data,
    width: png.width,
    height: png.height,
  };
}

describe('GET /users/:userId/qr (V6-1)', () => {
  let app: FastifyInstance;
  const redisStore = new Map<string, string>();
  const rateCounts = new Map<string, number>();

  const mockProfiles = new Map<
    string,
    { userId: string; username: string; isPrivate?: boolean }
  >([
    ['usr_pub_1', { userId: 'usr_pub_1', username: 'alice_qr', isPrivate: false }],
    ['usr_priv_2', { userId: 'usr_priv_2', username: 'secret_bob', isPrivate: true }],
  ]);

  let findOneSpy: ReturnType<typeof vi.fn>;
  let redisGetSpy: ReturnType<typeof vi.fn>;
  let redisSetSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    vi.spyOn(mongoDb, 'isMongoHealthy').mockResolvedValue(true);
    vi.spyOn(redisDb, 'isRedisHealthy').mockResolvedValue(true);

    findOneSpy = vi.fn(async (filter: { userId?: string }) => {
      if (!filter?.userId) return null;
      return mockProfiles.get(filter.userId) ?? null;
    });

    vi.spyOn(mongoDb, 'getProfilesCollection').mockReturnValue({
      findOne: findOneSpy,
    } as any);

    redisGetSpy = vi.fn(async (key: string) => redisStore.get(key) ?? null);
    redisSetSpy = vi.fn(async (key: string, val: string) => {
      redisStore.set(key, val);
      return 'OK';
    });

    const mockRedis = {
      get: redisGetSpy,
      set: redisSetSpy,
      del: vi.fn(async (...keys: string[]) => {
        let removed = 0;
        for (const k of keys) {
          if (redisStore.delete(k)) removed++;
        }
        return removed;
      }),
      pipeline: vi.fn(() => {
        const ops: Array<() => unknown> = [];
        const pipe = {
          incr: vi.fn((key: string) => {
            ops.push(() => {
              const next = (rateCounts.get(key) ?? 0) + 1;
              rateCounts.set(key, next);
              return next;
            });
            return pipe;
          }),
          expire: vi.fn(() => {
            ops.push(() => 1);
            return pipe;
          }),
          exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
        };
        return pipe;
      }),
    };
    vi.spyOn(redisDb, 'getRedisClient').mockReturnValue(mockRedis as any);

    app = await buildApp();
    await app.ready();
  });

  beforeEach(() => {
    redisStore.clear();
    rateCounts.clear();
    findOneSpy.mockClear();
    redisGetSpy.mockClear();
    redisSetSpy.mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  it('1. GET /users/:userId/qr returns valid 256x256 PNG without auth and encodes public profile URL', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/users/usr_pub_1/qr',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('public, max-age=86400');

    const buf = res.rawPayload;
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const decoded = decodeQrPng(buf);
    expect(decoded.width).toBe(256);
    expect(decoded.height).toBe(256);
    expect(decoded.data).toBe(`${getWebPublicUrl()}/alice_qr`);
  });

  it('2. Supports size=512 query param and rejects invalid size values', async () => {
    const res512 = await app.inject({
      method: 'GET',
      url: '/users/usr_pub_1/qr?size=512',
    });

    expect(res512.statusCode).toBe(200);
    const decoded = decodeQrPng(res512.rawPayload);
    expect(decoded.width).toBe(512);
    expect(decoded.height).toBe(512);
    expect(decoded.data).toBe(`${getWebPublicUrl()}/alice_qr`);

    const badSize = await app.inject({
      method: 'GET',
      url: '/users/usr_pub_1/qr?size=128',
    });
    expect(badSize.statusCode).toBe(400);
  });

  it('3. Private user QR works without auth and encodes /u/:userId', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/users/usr_priv_2/qr',
    });

    expect(res.statusCode).toBe(200);
    const decoded = decodeQrPng(res.rawPayload);
    expect(decoded.data).toBe(`${getWebPublicUrl()}/u/usr_priv_2`);
  });

  it('4. Serves cached PNG on subsequent calls without querying MongoDB again', async () => {
    const first = await app.inject({
      method: 'GET',
      url: '/users/usr_pub_1/qr?size=256',
    });
    expect(first.statusCode).toBe(200);
    expect(findOneSpy).toHaveBeenCalledTimes(1);
    expect(redisSetSpy).toHaveBeenCalledWith(
      'qr:usr_pub_1:256',
      expect.any(String),
      'EX',
      86400
    );

    const second = await app.inject({
      method: 'GET',
      url: '/users/usr_pub_1/qr?size=256',
    });
    expect(second.statusCode).toBe(200);
    expect(findOneSpy).toHaveBeenCalledTimes(1);
    expect(second.rawPayload).toEqual(first.rawPayload);
  });

  it('5. Returns 404 for unknown user and enforces 60/min IP rate limit', async () => {
    const notFound = await app.inject({
      method: 'GET',
      url: '/users/usr_does_not_exist/qr',
    });
    expect(notFound.statusCode).toBe(404);

    // Trigger rate limit after 60 total requests from this IP
    let hit429 = false;
    for (let i = 0; i < 65; i++) {
      const r = await app.inject({
        method: 'GET',
        url: '/users/usr_pub_1/qr',
      });
      if (r.statusCode === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });
});
