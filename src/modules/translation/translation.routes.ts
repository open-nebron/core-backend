import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { env } from '../../config/env.js';
import { createRedisRateLimiter } from '../../plugins/rate-limit.js';
import { InvalidInternalTokenError } from '../../utils/errors.js';
import {
  defaultTranslationService,
  translateRequestSchema,
} from './translation.service.js';

function assertInternalToken(request: FastifyRequest): void {
  const tokenHeader =
    (request.headers['x-internal-token'] as string | undefined) ||
    (request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice('Bearer '.length).trim()
      : undefined);

  if (!tokenHeader || tokenHeader !== env.INTERNAL_TOKEN) {
    throw new InvalidInternalTokenError();
  }
}

const internalTranslateRateLimiter = createRedisRateLimiter({
  limit: 600,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:internal_translate',
  keyGenerator: (req) =>
    (req.headers['x-internal-token'] as string | undefined) || req.ip || 'internal',
});

export const translationRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // POST /internal/translate
  app.post(
    '/internal/translate',
    {
      preHandler: [
        async (request) => {
          assertInternalToken(request);
        },
        internalTranslateRateLimiter,
      ],
      schema: {
        description: 'Internal text translation endpoint (called by chat-service)',
        tags: ['Internal'],
        body: {
          type: 'object',
          required: ['text', 'targetLang'],
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 5000 },
            targetLang: { type: 'string' },
            sourceLang: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              translatedText: { type: 'string' },
              detectedLang: { type: 'string' },
              targetLang: { type: 'string' },
              fromCache: { type: 'boolean' },
            },
            required: ['translatedText', 'detectedLang', 'targetLang'],
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = translateRequestSchema.parse(request.body);
      const result = await defaultTranslationService.translate(parsed);
      return reply.status(200).send(result);
    }
  );
};
