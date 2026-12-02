import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authenticateRequest, optionalAuthenticateRequest } from '../../auth/hook.js';
import { createRedisRateLimiter } from '../../plugins/rate-limit.js';
import {
  defaultLocationService,
  liveShareCreateBodySchema,
  liveShareUpdateBodySchema,
  LocationService,
  profileLocationBodySchema,
  staticShareBodySchema,
} from './location.service.js';

const profileLocationRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_profile',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const staticShareRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_static',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const liveShareCreateRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_live_create',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const liveShareUpdateRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_live_update',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const liveShareStopRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_live_stop',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const locationReadRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:location_read',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

export function buildLocationRoutes(
  service: LocationService = defaultLocationService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    // POST /location/profile (10/min)
    app.post(
      '/location/profile',
      {
        preHandler: [authenticateRequest, profileLocationRateLimiter],
        schema: {
          description: 'Set opt-in profile location (rounded to 3 decimal places)',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const body = profileLocationBodySchema.parse(request.body ?? {});
        const location = await service.setProfileLocation(request.user.userId, body);
        return reply.status(200).send({ location });
      }
    );

    // DELETE /location/profile (10/min)
    app.delete(
      '/location/profile',
      {
        preHandler: [authenticateRequest, profileLocationRateLimiter],
        schema: {
          description: 'Disable/remove profile location visibility',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        await service.removeProfileLocation(request.user.userId);
        return reply.status(204).send();
      }
    );

    // GET /location/profile/:userId (public, privacy-aware)
    app.get<{ Params: { userId: string } }>(
      '/location/profile/:userId',
      {
        preHandler: [optionalAuthenticateRequest, locationReadRateLimiter],
        schema: {
          description: 'Fetch public profile location if visible and allowed by privacy rules',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const location = await service.getProfileLocation(
          request.params.userId,
          request.user?.userId
        );
        return reply.status(200).send(location);
      }
    );

    // POST /location/share-static (30/min)
    app.post(
      '/location/share-static',
      {
        preHandler: [authenticateRequest, staticShareRateLimiter],
        schema: {
          description: 'Share one-shot static location in a chat conversation',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const body = staticShareBodySchema.parse(request.body ?? {});
        const result = await service.shareStaticLocation(request.user.userId, body);
        return reply.status(201).send(result);
      }
    );

    // POST /location/share-live (10/min)
    app.post(
      '/location/share-live',
      {
        preHandler: [authenticateRequest, liveShareCreateRateLimiter],
        schema: {
          description: 'Start sharing live location (15m, 1h, or 8h) in a conversation',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const body = liveShareCreateBodySchema.parse(request.body ?? {});
        const result = await service.shareLiveLocation(request.user.userId, body);
        return reply.status(201).send(result);
      }
    );

    // PATCH /location/share-live/:shareId (120/min)
    app.patch<{ Params: { shareId: string } }>(
      '/location/share-live/:shareId',
      {
        preHandler: [authenticateRequest, liveShareUpdateRateLimiter],
        schema: {
          description: 'Update live location coordinates while share is active',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const body = liveShareUpdateBodySchema.parse(request.body ?? {});
        const result = await service.updateLiveLocation(
          request.user.userId,
          request.params.shareId,
          body
        );
        return reply.status(200).send(result);
      }
    );

    // DELETE /location/share-live/:shareId (30/min)
    app.delete<{ Params: { shareId: string } }>(
      '/location/share-live/:shareId',
      {
        preHandler: [authenticateRequest, liveShareStopRateLimiter],
        schema: {
          description: 'Stop active live location sharing immediately (owner only)',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        await service.stopLiveLocation(request.user.userId, request.params.shareId);
        return reply.status(204).send();
      }
    );

    // GET /location/share/:shareId (120/min)
    app.get<{ Params: { shareId: string } }>(
      '/location/share/:shareId',
      {
        preHandler: [authenticateRequest, locationReadRateLimiter],
        schema: {
          description: 'Get static or active live location share details (membership verified)',
          tags: ['Location'],
        },
      },
      async (request, reply) => {
        const share = await service.getShare(request.user.userId, request.params.shareId);
        return reply.status(200).send(share);
      }
    );
  };
}

export const locationRoutes: FastifyPluginAsync = buildLocationRoutes();
