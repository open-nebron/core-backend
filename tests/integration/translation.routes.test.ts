import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import { env } from '../../src/config/env.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { TRANSLATION_CACHE_TTL_SECONDS } from '../../src/modules/translation/translation.service.js';
import { getOrCreateTestAuthKeys } from '../mocks/jwt.mock.js';

describe('POST /internal/translate (V6-2)', () => {
  let app: FastifyInstance;
  const redisStore = new Map<string, string>();
  const redisTtls = new Map<string, number>();
  const rateCounts = new Map<string, number>();

  let redisGetSpy: ReturnType<typeof vi.fn>;
  let redisSetSpy: ReturnType<typeof vi.fn>;

  const origOpenAiKey = env.OPENAI_API_KEY;
  const origDeepLKey = env.DEEPL_API_KEY;
  const origProvider = env.DECISION_TRANSLATION_PROVIDER;

  beforeAll(async () => {
    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    vi.spyOn(mongoDb, 'isMongoHealthy').mockResolvedValue(true);
    vi.spyOn(redisDb, 'isRedisHealthy').mockResolvedValue(true);

    redisGetSpy = vi.fn(async (key: string) => redisStore.get(key) ?? null);
    redisSetSpy = vi.fn(async (key: string, val: string, _mode?: string, ttl?: number) => {
      redisStore.set(key, val);
      if (typeof ttl === 'number') {
        redisTtls.set(key, ttl);
      }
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
    redisTtls.clear();
    rateCounts.clear();
    redisGetSpy.mockClear();
    redisSetSpy.mockClear();
    env.DECISION_TRANSLATION_PROVIDER = 'openai';
    env.OPENAI_API_KEY = 'sk-test-openai-key';
    env.DEEPL_API_KEY = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    env.OPENAI_API_KEY = origOpenAiKey;
    env.DEEPL_API_KEY = origDeepLKey;
    env.DECISION_TRANSLATION_PROVIDER = origProvider;
    await app.close();
  });

  it('1. Rejects missing or invalid x-internal-token with 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      payload: { text: 'Hola mundo', targetLang: 'en' },
    });
    expect(res.statusCode).toBe(401);

    const bad = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': 'wrong-token' },
      payload: { text: 'Hola mundo', targetLang: 'en' },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('2. Translates via mocked OpenAI gpt-4o-mini, auto-detects source lang, and caches for 30 days', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.openai.com/v1/chat/completions');
      const parsedBody = JSON.parse(String(init?.body));
      expect(parsedBody.model).toBe('gpt-4o-mini');
      expect(parsedBody.messages[0].content).toBe(
        'Translate to en. Preserve formatting, emoji, and @mentions. Return only the translation.'
      );
      expect(parsedBody.messages[1].content).toBe('Hola @alice! 🎉');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hello @alice! 🎉' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { text: 'Hola @alice! 🎉', targetLang: 'en' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      translatedText: 'Hello @alice! 🎉',
      detectedLang: 'es',
      targetLang: 'en',
      fromCache: false,
    });

    const expectedKey = `translation:${crypto.createHash('sha256').update('Hola @alice! 🎉').digest('hex')}:en`;
    expect(redisStore.has(expectedKey)).toBe(true);
    expect(redisTtls.get(expectedKey)).toBe(TRANSLATION_CACHE_TTL_SECONDS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second call hits cache without calling OpenAI again
    const cachedRes = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { text: 'Hola @alice! 🎉', targetLang: 'en' },
    });

    expect(cachedRes.statusCode).toBe(200);
    expect(cachedRes.json()).toEqual({
      translatedText: 'Hello @alice! 🎉',
      detectedLang: 'es',
      targetLang: 'en',
      fromCache: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('3. Respects DeepL provider when DECISION_TRANSLATION_PROVIDER=deepl', async () => {
    env.DECISION_TRANSLATION_PROVIDER = 'deepl';
    env.DEEPL_API_KEY = 'deepl-key-123:fx';

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api-free.deepl.com/v2/translate');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(
        'DeepL-Auth-Key deepl-key-123:fx'
      );
      return new Response(
        JSON.stringify({
          translations: [{ text: 'Bonjour le monde', detected_source_language: 'EN' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { text: 'Hello world', targetLang: 'fr' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      translatedText: 'Bonjour le monde',
      detectedLang: 'en',
      targetLang: 'fr',
      fromCache: false,
    });
  });

  it('4. Returns 503 when OPENAI_API_KEY is missing on cache miss and enforces 600/min rate limit', async () => {
    env.OPENAI_API_KEY = '';

    const missingKeyRes = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { text: 'Hola', targetLang: 'en' },
    });
    expect(missingKeyRes.statusCode).toBe(503);

    const currentWindow = Math.floor(Date.now() / 1000 / 60);
    rateCounts.set(`ratelimit:internal_translate:${env.INTERNAL_TOKEN}:${currentWindow}`, 600);

    const limitedRes = await app.inject({
      method: 'POST',
      url: '/internal/translate',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { text: 'Hola', targetLang: 'en' },
    });
    expect(limitedRes.statusCode).toBe(429);
  });
});
