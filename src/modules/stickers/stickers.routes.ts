import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { env } from '../../config/env.js';
import { authenticateRequest } from '../../auth/hook.js';
import { InvalidInternalTokenError } from '../../utils/errors.js';
import {
  confirmUploadRateLimiter,
  createRedisRateLimiter,
  uploadUrlRateLimiter,
} from '../../plugins/rate-limit.js';

const stickerReadRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:stickers_read',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});
import {
  defaultStickerService,
  stickerItemConfirmSchema,
  stickerItemUploadUrlSchema,
  stickerPackConfirmSchema,
  stickerUploadUrlSchema,
  type StickerService,
} from './stickers.service.js';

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

export function buildStickerRoutes(service: StickerService = defaultStickerService): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    // 1. POST /sticker-packs/upload-url
    app.post(
      '/sticker-packs/upload-url',
      {
        preHandler: [authenticateRequest, uploadUrlRateLimiter],
        schema: {
          description: 'Request a presigned POST slot for sticker pack cover upload',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerUploadUrlSchema.parse(request.body ?? {});
        const slot = await service.createPackCoverUploadUrl(request.user.userId, body);
        return reply.status(200).send(slot);
      }
    );

    // 2. POST /sticker-packs/confirm
    app.post(
      '/sticker-packs/confirm',
      {
        preHandler: [authenticateRequest, confirmUploadRateLimiter],
        schema: {
          description: 'Confirm uploaded sticker pack cover and create sticker pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerPackConfirmSchema.parse(request.body ?? {});
        const pack = await service.confirmPackCreation(request.user.userId, body);
        return reply.status(201).send({ pack });
      }
    );

    // 3. GET /sticker-packs
    app.get(
      '/sticker-packs',
      {
        preHandler: [authenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'List sticker packs (my packs, public/trending, or space packs)',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const query = (request.query as {
          scope?: string;
          spaceId?: string;
          includeStickers?: string;
          limit?: string;
        }) || {};
        const scope =
          query.scope === 'public' || query.scope === 'trending' ? query.scope : 'mine';
        const includeStickers = query.includeStickers === '1' || query.includeStickers === 'true';
        const limit = query.limit ? Number(query.limit) : undefined;

        const packs = await service.listPacks(request.user.userId, {
          scope,
          spaceId: query.spaceId,
          includeStickers,
          limit: Number.isFinite(limit) ? limit : undefined,
        });
        return reply.status(200).send({ packs });
      }
    );

    // 4. GET /sticker-packs/:id
    app.get<{ Params: { id: string } }>(
      '/sticker-packs/:id',
      {
        preHandler: [authenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'Fetch a single sticker pack and all its stickers',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const result = await service.getPackWithStickers(request.params.id, request.user.userId);
        return reply.status(200).send(result);
      }
    );

    // 5. POST /sticker-packs/:id/stickers/upload-url
    app.post<{ Params: { id: string } }>(
      '/sticker-packs/:id/stickers/upload-url',
      {
        preHandler: [authenticateRequest, uploadUrlRateLimiter],
        schema: {
          description: 'Request a presigned POST slot for adding a sticker to a pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerItemUploadUrlSchema.parse(request.body ?? {});
        const slot = await service.createStickerItemUploadUrl(
          request.params.id,
          request.user.userId,
          body
        );
        return reply.status(200).send(slot);
      }
    );

    // 6. POST /sticker-packs/:id/stickers/confirm
    app.post<{ Params: { id: string } }>(
      '/sticker-packs/:id/stickers/confirm',
      {
        preHandler: [authenticateRequest, confirmUploadRateLimiter],
        schema: {
          description: 'Confirm uploaded sticker asset and add it to the pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerItemConfirmSchema.parse(request.body ?? {});
        const sticker = await service.confirmStickerItem(
          request.params.id,
          request.user.userId,
          body
        );
        return reply.status(201).send({ sticker });
      }
    );

    // 7. DELETE /sticker-packs/:id/stickers/:stickerId
    app.delete<{ Params: { id: string; stickerId: string } }>(
      '/sticker-packs/:id/stickers/:stickerId',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Delete a sticker from a pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        await service.deleteSticker(
          request.params.id,
          request.params.stickerId,
          request.user.userId
        );
        return reply.status(204).send();
      }
    );

    // 8. DELETE /sticker-packs/:id
    app.delete<{ Params: { id: string } }>(
      '/sticker-packs/:id',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Delete a sticker pack and cascade delete all its stickers',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        await service.deletePack(request.params.id, request.user.userId);
        return reply.status(204).send();
      }
    );

    // 9. POST /sticker-packs/:id/publish
    app.post<{ Params: { id: string } }>(
      '/sticker-packs/:id/publish',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Publish (or moderate) a sticker pack to the public catalog',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const desiredPublic =
          typeof (request.body as { isPublic?: unknown } | undefined)?.isPublic === 'boolean'
            ? ((request.body as { isPublic: boolean }).isPublic)
            : true;
        const pack = await service.publishPack(
          request.params.id,
          request.user.userId,
          desiredPublic
        );
        return reply.status(200).send({ pack });
      }
    );

    // Internal endpoints for chat-service
    app.get(
      '/internal/stickers/batch',
      {
        preHandler: [
          async (request) => {
            assertInternalToken(request);
          },
        ],
        schema: {
          description: 'Batch internal sticker lookup for reaction pill hydration',
          tags: ['Internal'],
        },
      },
      async (request, reply) => {
        const query = (request.query as { ids?: string }) || {};
        const ids = (query.ids || '').split(',').filter(Boolean);
        const stickers = await service.batchLookupInternal(ids);
        return reply.status(200).send({ stickers });
      }
    );

    app.get<{ Params: { stickerId: string } }>(
      '/internal/stickers/:stickerId',
      {
        preHandler: [
          async (request) => {
            assertInternalToken(request);
          },
        ],
        schema: {
          description: 'Internal sticker lookup and access check for chat-service',
          tags: ['Internal'],
        },
      },
      async (request, reply) => {
        const query = (request.query as { userId?: string; trackUsage?: string }) || {};
        const result = await service.resolveStickerInternal(request.params.stickerId, {
          userId: query.userId,
          trackUsage: query.trackUsage === '1' || query.trackUsage === 'true',
        });
        return reply.status(200).send(result);
      }
    );
  };
}

export const stickerRoutes: FastifyPluginAsync = buildStickerRoutes();
