import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { env } from '../../config/env.js';
import { authenticateRequest, optionalAuthenticateRequest } from '../../auth/hook.js';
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
  stickerCopySchema,
  stickerItemConfirmSchema,
  stickerItemUploadUrlSchema,
  stickerPackConfirmSchema,
  stickerPackCreateSchema,
  stickerPackUpdateSchema,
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
    // 0. POST /sticker-packs (direct metadata pack creation used by mobile settings)
    app.post(
      '/sticker-packs',
      {
        preHandler: [authenticateRequest, confirmUploadRateLimiter],
        schema: {
          description: 'Create a sticker pack directly by title/name',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerPackCreateSchema.parse(request.body ?? {});
        const pack = await service.createPack(request.user.userId, body);
        return reply.status(201).send({ pack });
      }
    );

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
          description: 'List sticker packs (mine, saved, available, public/trending, or space packs)',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const query = (request.query as {
          scope?: string;
          spaceId?: string;
          q?: string;
          includeStickers?: string;
          limit?: string;
        }) || {};
        const scope =
          query.scope === 'public' ||
          query.scope === 'trending' ||
          query.scope === 'saved' ||
          query.scope === 'available'
            ? query.scope
            : 'mine';
        const includeStickers = query.includeStickers === '1' || query.includeStickers === 'true';
        const limit = query.limit ? Number(query.limit) : undefined;

        const packs = await service.listPacks(request.user.userId, {
          scope,
          spaceId: query.spaceId,
          query: query.q,
          includeStickers,
          limit: Number.isFinite(limit) ? limit : undefined,
        });
        return reply.status(200).send({ packs });
      }
    );

    // 3b. GET /sticker-packs/shared/:code
    app.get<{ Params: { code: string } }>(
      '/sticker-packs/shared/:code',
      {
        preHandler: [optionalAuthenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'Preview a shared public sticker pack by share code',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const result = await service.getSharedPack(request.params.code, request.user?.userId);
        return reply.status(200).send(result);
      }
    );

    // 3c. POST /sticker-packs/shared/:code/save
    app.post<{ Params: { code: string } }>(
      '/sticker-packs/shared/:code/save',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Save/install a shared public sticker pack by share code',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const result = await service.saveSharedPack(request.params.code, request.user.userId);
        return reply.status(200).send(result);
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

    // 4b. PATCH /sticker-packs/:id
    app.patch<{ Params: { id: string } }>(
      '/sticker-packs/:id',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Update sticker pack metadata or visibility (public vs private)',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerPackUpdateSchema.parse(request.body ?? {});
        const pack = await service.updatePack(request.params.id, request.user.userId, body);
        return reply.status(200).send({ pack });
      }
    );

    // 4c. POST /sticker-packs/:id/share
    app.post<{ Params: { id: string } }>(
      '/sticker-packs/:id/share',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Get or generate share code/link for a public sticker pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const result = await service.sharePack(request.params.id, request.user.userId);
        return reply.status(200).send(result);
      }
    );

    // 4d. POST /sticker-packs/:id/save & DELETE /sticker-packs/:id/save
    app.post<{ Params: { id: string } }>(
      '/sticker-packs/:id/save',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Save/install a public sticker pack into your picker',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const result = await service.savePack(request.params.id, request.user.userId);
        return reply.status(200).send(result);
      }
    );

    app.delete<{ Params: { id: string } }>(
      '/sticker-packs/:id/save',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Remove a saved sticker pack from your picker',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        await service.unsavePack(request.params.id, request.user.userId);
        return reply.status(204).send();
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

    // 10. Individual Sticker Actions (Favorites, Search, Chat Hold Inspection, Copy to Pack)
    app.get(
      '/stickers/favorites',
      {
        preHandler: [authenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'List user favorite stickers',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const favorites = await service.listFavorites(request.user.userId);
        return reply.status(200).send({ favorites });
      }
    );

    app.get(
      '/stickers/search',
      {
        preHandler: [authenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'Search accessible and public stickers by name or pack',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const query = (request.query as { q?: string; limit?: string }) || {};
        const limit = query.limit ? Number(query.limit) : undefined;
        const stickers = await service.searchStickers(
          request.user.userId,
          query.q || '',
          Number.isFinite(limit) ? limit : undefined
        );
        return reply.status(200).send({ stickers });
      }
    );

    app.get<{ Params: { stickerId: string } }>(
      '/stickers/:stickerId/info',
      {
        preHandler: [authenticateRequest, stickerReadRateLimiter],
        schema: {
          description: 'Inspect sticker & pack info (respecting private pack boundaries)',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const info = await service.inspectSticker(request.params.stickerId, request.user.userId);
        return reply.status(200).send(info);
      }
    );

    app.post<{ Params: { stickerId: string } }>(
      '/stickers/:stickerId/favorite',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Favorite a sticker for quick access in chat',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const res = await service.addFavorite(request.params.stickerId, request.user.userId);
        return reply.status(200).send(res);
      }
    );

    app.delete<{ Params: { stickerId: string } }>(
      '/stickers/:stickerId/favorite',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Remove a sticker from favorites',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        await service.removeFavorite(request.params.stickerId, request.user.userId);
        return reply.status(204).send();
      }
    );

    app.post<{ Params: { stickerId: string } }>(
      '/stickers/:stickerId/copy',
      {
        preHandler: [authenticateRequest, confirmUploadRateLimiter],
        schema: {
          description: 'Copy a public or own sticker into one of your packs',
          tags: ['Stickers'],
        },
      },
      async (request, reply) => {
        const body = stickerCopySchema.parse(request.body ?? {});
        const result = await service.copyStickerToPack(
          request.params.stickerId,
          request.user.userId,
          body
        );
        return reply.status(201).send(result);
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
