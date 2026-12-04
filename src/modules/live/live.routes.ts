import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { env } from '../../config/env.js';
import { authenticateRequest, optionalAuthenticateRequest } from '../../auth/hook.js';
import { createRedisRateLimiter, decrementRedisRateLimit } from '../../plugins/rate-limit.js';
import { ForbiddenError } from '../../utils/errors.js';
import {
  createLiveStreamSchema,
  defaultLiveStreamingService,
  endLiveStreamSchema,
  goLiveStreamSchema,
  listLiveChatQuerySchema,
  listLiveStreamsQuerySchema,
  LiveStreamingService,
  postLiveChatSchema,
} from './live.service.js';

const createStreamRateLimitConfig = {
  limit: 3,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:live_create',
  keyGenerator: (req: { user?: { userId?: string }; ip?: string }) =>
    req.user?.userId || req.ip || 'anonymous',
};

const createStreamRateLimiter = createRedisRateLimiter(createStreamRateLimitConfig);

const listStreamsRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:live_list',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const liveChatRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:live_chat',
  keyGenerator: (req) => {
    const params = req.params as { id?: string };
    return `${req.user?.userId || req.ip || 'anonymous'}:${params.id || 'unknown'}`;
  },
});

const verifyInternal = async (request: { headers: Record<string, any> }) => {
  const token =
    request.headers['x-internal-token'] ||
    (typeof request.headers.authorization === 'string'
      ? request.headers.authorization.replace(/^Bearer\s+/i, '')
      : '');
  if (!token || token !== env.INTERNAL_TOKEN) {
    throw new ForbiddenError('Forbidden internal call', 'forbidden');
  }
};

export function buildLiveRoutes(
  service: LiveStreamingService = defaultLiveStreamingService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    // POST /live/streams (3/hour)
    app.post(
      '/live/streams',
      {
        bodyLimit: 524288, // Allow up to 512KB payloads for base64 live stream thumbnails (max 256KB in Zod)
        preHandler: [authenticateRequest, createStreamRateLimiter],
        schema: {
          description: 'Create/schedule a live stream with RTMP or WHIP ingest',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        try {
          const body = createLiveStreamSchema.parse(request.body ?? {});
          const res = await service.createStream(request.user.userId, body);
          return reply.status(201).send(res);
        } catch (err) {
          // Do not consume a 3/hr live creation slot when validation or concurrency checks reject the attempt.
          await decrementRedisRateLimit(createStreamRateLimitConfig, request);
          throw err;
        }
      }
    );

    // POST /live/streams/:id/go-live
    app.post<{ Params: { id: string } }>(
      '/live/streams/:id/go-live',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Transition scheduled stream to live and notify followers',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const body = goLiveStreamSchema.parse(request.body ?? {});
        await service.goLive(request.user.userId, request.params.id, body);
        return reply.status(204).send();
      }
    );

    // POST /live/streams/:id/end
    app.post<{ Params: { id: string } }>(
      '/live/streams/:id/end',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'End a live stream and close its LiveKit room',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const body = endLiveStreamSchema.parse(request.body ?? {});
        await service.endStream(request.user.userId, request.params.id, body.reason || 'host_ended');
        return reply.status(204).send();
      }
    );

    // GET /live/streams (120/min)
    app.get(
      '/live/streams',
      {
        preHandler: [optionalAuthenticateRequest, listStreamsRateLimiter],
        schema: {
          description: 'Discover active or recent live streams sorted by viewer count',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const query = listLiveStreamsQuerySchema.parse(request.query ?? {});
        const streams = await service.listStreams({
          status: query.status,
          category: query.category,
          limit: query.limit,
          viewerUserId: request.user?.userId,
        });
        return reply.status(200).send({ streams });
      }
    );

    // GET /live/streams/:id
    app.get<{ Params: { id: string } }>(
      '/live/streams/:id',
      {
        preHandler: [optionalAuthenticateRequest, listStreamsRateLimiter],
        schema: {
          description: 'Get single live stream metadata',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const stream = await service.getStream(request.params.id, request.user?.userId);
        return reply.status(200).send({ stream });
      }
    );

    // GET /live/streams/:id/watch-token
    app.get<{ Params: { id: string } }>(
      '/live/streams/:id/watch-token',
      {
        preHandler: [authenticateRequest],
        schema: {
          description: 'Get subscribe-only LiveKit watch token for a live stream',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const res = await service.getWatchToken(request.params.id, request.user.userId);
        return reply.status(200).send(res);
      }
    );

    // POST /live/streams/:id/chat (30/min per user per stream)
    app.post<{ Params: { id: string } }>(
      '/live/streams/:id/chat',
      {
        preHandler: [authenticateRequest, liveChatRateLimiter],
        schema: {
          description: 'Send ephemeral chat message to live stream',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const body = postLiveChatSchema.parse(request.body ?? {});
        const message = await service.postChatMessage(
          request.params.id,
          request.user.userId,
          body.body
        );
        return reply.status(201).send({ message });
      }
    );

    // GET /live/streams/:id/chat
    app.get<{ Params: { id: string } }>(
      '/live/streams/:id/chat',
      {
        preHandler: [authenticateRequest, listStreamsRateLimiter],
        schema: {
          description: 'Fetch paginated ephemeral chat history for a live stream',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const query = listLiveChatQuerySchema.parse(request.query ?? {});
        const res = await service.listChatMessages(request.params.id, request.user.userId, query);
        return reply.status(200).send(res);
      }
    );

    // GET /users/:userId/live-streams
    app.get<{ Params: { userId: string } }>(
      '/users/:userId/live-streams',
      {
        preHandler: [optionalAuthenticateRequest, listStreamsRateLimiter],
        schema: {
          description: 'List live and past streams hosted by a user',
          tags: ['Live'],
        },
      },
      async (request, reply) => {
        const q = (request.query as { limit?: string }) || {};
        const limit = q.limit ? Math.min(Math.max(Number(q.limit) || 20, 1), 50) : 20;
        const streams = await service.listUserStreams(
          request.params.userId,
          request.user?.userId,
          limit
        );
        return reply.status(200).send({ streams });
      }
    );

    // Internal routes for chat-service and voice-service webhooks
    app.post<{ Params: { id: string }; Body: { userId?: string; body?: string } }>(
      '/internal/live/streams/:id/chat',
      {
        preHandler: [
          verifyInternal,
          createRedisRateLimiter({
            limit: 30,
            windowSeconds: 60,
            keyPrefix: 'ratelimit:live_chat',
            keyGenerator: (req) => {
              const b = (req.body as { userId?: string } | undefined) || {};
              const p = req.params as { id?: string };
              return `${b.userId || req.ip}:${p.id || 'unknown'}`;
            },
          }),
        ],
      },
      async (request, reply) => {
        const userId = String(request.body?.userId || '').trim();
        const parsed = postLiveChatSchema.parse({ body: request.body?.body ?? '' });
        if (!userId) {
          throw new ForbiddenError('userId is required', 'invalid_payload');
        }
        const message = await service.postChatMessage(request.params.id, userId, parsed.body);
        return reply.status(201).send({ message });
      }
    );

    app.post<{ Params: { id: string }; Body: { userId?: string } }>(
      '/internal/live/streams/:id/viewer-check',
      { preHandler: [verifyInternal] },
      async (request, reply) => {
        const userId = String(request.body?.userId || '').trim();
        if (!userId) return reply.status(200).send({ allowed: false });
        const res = await service.checkViewerAccess(request.params.id, userId);
        return reply.status(200).send(res);
      }
    );

    app.post<{
      Body: {
        event?: string;
        roomName?: string;
        participantIdentity?: string;
        numParticipants?: number;
      };
    }>(
      '/internal/live/webhook-room-event',
      { preHandler: [verifyInternal] },
      async (request, reply) => {
        const res = await service.handleLiveKitRoomEvent({
          event: String(request.body?.event || ''),
          roomName: request.body?.roomName,
          participantIdentity: request.body?.participantIdentity,
          numParticipants: request.body?.numParticipants,
        });
        return reply.status(200).send(res);
      }
    );
  };
}

export const liveRoutes: FastifyPluginAsync = buildLiveRoutes();
