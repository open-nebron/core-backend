import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateRequest, optionalAuthenticateRequest, requireAdmin } from '../../../auth/hook.js';
import { feedRateLimiter, publicHashtagReadRateLimiter } from '../../../plugins/rate-limit.js';
import { defaultPostService } from '../posts/service.js';
import {
  hashtagParamSchema,
  hashtagPostsQuerySchema,
  trendingHashtagsQuerySchema,
} from '../validate.js';
import {
  defaultHashtagModerationService,
  HashtagBannedError,
  normalizeHashtag,
} from './moderation.service.js';

interface HashtagParams {
  tag: string;
}

interface HashtagPostsQuery {
  limit?: number;
  before?: string;
  tab?: 'recent' | 'top' | 'media';
}

interface TrendingQuery {
  limit?: number;
}

const banHashtagBodySchema = z.object({
  reason: z.string().trim().min(10, 'Reason must be at least 10 characters').max(500),
});

const followedHashtagsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.string().trim().optional(),
});

const adminBannedListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: z.string().trim().optional(),
});

const adminModerationQueueQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'removed', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: z.string().trim().optional(),
  type: z.enum(['post', 'comment', 'reel']).optional(),
});

export const hashtagRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Static routes before dynamic /hashtags/:tag
  app.get<{ Querystring: TrendingQuery }>(
    '/hashtags/trending',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get trending hashtags over the last 7 days sorted by post count (excludes banned)',
        tags: ['Social - Hashtags'],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
          },
        },
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                tag: { type: 'string' },
                postCount: { type: 'integer' },
              },
              required: ['tag', 'postCount'],
            },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: TrendingQuery }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      const parsedQuery = trendingHashtagsQuerySchema.parse(request.query);
      const trending = await defaultPostService.getTrendingHashtags(viewerId, parsedQuery.limit);
      return reply.status(200).send(trending);
    }
  );

  app.get(
    '/users/me/followed-hashtags',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'List hashtags followed by the authenticated user sorted by followedAt DESC',
        tags: ['Social - Hashtags'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { limit, before } = followedHashtagsQuerySchema.parse(request.query);
      const result = await defaultHashtagModerationService.getFollowedHashtags(
        request.user.userId,
        limit,
        before
      );
      return reply.status(200).send(result);
    }
  );

  app.get(
    '/feed/followed-hashtags',
    {
      preHandler: [authenticateRequest, feedRateLimiter],
      schema: {
        description: 'Get feed of posts from hashtags followed by the authenticated user',
        tags: ['Social - Hashtags'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { limit, before } = hashtagPostsQuerySchema.parse(request.query);
      const result = await defaultHashtagModerationService.getFollowedHashtagsFeed(
        request.user.userId,
        limit,
        before
      );
      return reply.status(200).send(result);
    }
  );

  app.get<{ Params: HashtagParams }>(
    '/hashtags/:tag',
    {
      preHandler: [optionalAuthenticateRequest, publicHashtagReadRateLimiter],
      schema: {
        description: 'Get public hashtag metadata, follower count, and banned status',
        tags: ['Social - Hashtags'],
      },
    },
    async (request: FastifyRequest<{ Params: HashtagParams }>, reply: FastifyReply) => {
      const summary = await defaultHashtagModerationService.getHashtagSummary(
        request.params.tag,
        request.user?.userId
      );
      return reply.status(200).send(summary);
    }
  );

  app.post<{ Params: HashtagParams }>(
    '/hashtags/:tag/follow',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Follow a hashtag (idempotent, cap 100)',
        tags: ['Social - Hashtags'],
      },
    },
    async (request: FastifyRequest<{ Params: HashtagParams }>, reply: FastifyReply) => {
      await defaultHashtagModerationService.followHashtag(request.user.userId, request.params.tag);
      return reply.status(204).send();
    }
  );

  app.delete<{ Params: HashtagParams }>(
    '/hashtags/:tag/follow',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Unfollow a hashtag (idempotent)',
        tags: ['Social - Hashtags'],
      },
    },
    async (request: FastifyRequest<{ Params: HashtagParams }>, reply: FastifyReply) => {
      await defaultHashtagModerationService.unfollowHashtag(request.user.userId, request.params.tag);
      return reply.status(204).send();
    }
  );

  app.get<{ Params: HashtagParams; Querystring: HashtagPostsQuery }>(
    '/hashtags/:tag/posts',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get posts containing a given hashtag sorted DESC by createdAt',
        tags: ['Social - Hashtags'],
        params: {
          type: 'object',
          properties: {
            tag: { type: 'string', minLength: 1 },
          },
          required: ['tag'],
        },
          querystring: {
            type: 'object',
            properties: {
              limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
              before: { type: 'string', format: 'date-time' },
              tab: { type: 'string', enum: ['recent', 'top', 'media'], default: 'recent' },
            },
          },
      },
    },
    async (
      request: FastifyRequest<{ Params: HashtagParams; Querystring: HashtagPostsQuery }>,
      reply: FastifyReply
    ) => {
      const viewerId = request.user.userId;
      const parsedParams = hashtagParamSchema.parse(request.params);
      const tag = normalizeHashtag(parsedParams.tag);
      const bannedDoc = await defaultHashtagModerationService.getBannedTagDoc(tag);
      if (bannedDoc) {
        return reply.status(404).send({
          error: {
            code: 'hashtag_banned',
            message: 'This hashtag is not available',
            reason: bannedDoc.reason,
          },
        });
      }

      const parsedQuery = hashtagPostsQuerySchema.parse(request.query);
      try {
        const result = await defaultPostService.getPostsByHashtag(
          viewerId,
          tag,
          parsedQuery.limit,
          parsedQuery.before,
          parsedQuery.tab
        );
        return reply.status(200).send(result);
      } catch (err) {
        if (err instanceof HashtagBannedError) {
          return reply.status(404).send({
            error: {
              code: 'hashtag_banned',
              message: 'This hashtag is not available',
              reason: err.reason,
            },
          });
        }
        throw err;
      }
    }
  );

  // Admin hashtag moderation
  app.get(
    '/admin/hashtags/banned',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'List banned hashtags with affected content counts (admin)',
        tags: ['Admin - Hashtags'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { limit, before } = adminBannedListQuerySchema.parse(request.query);
      const result = await defaultHashtagModerationService.listBannedHashtags(limit, before);
      return reply.status(200).send(result);
    }
  );

  app.post<{ Params: HashtagParams }>(
    '/admin/hashtags/:tag/ban',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Ban a hashtag and queue existing content using it for moderation (admin)',
        tags: ['Admin - Hashtags'],
      },
    },
    async (request: FastifyRequest<{ Params: HashtagParams }>, reply: FastifyReply) => {
      const { reason } = banHashtagBodySchema.parse(request.body);
      await defaultHashtagModerationService.banHashtag(request.params.tag, request.user.userId, reason);
      return reply.status(204).send();
    }
  );

  app.delete<{ Params: HashtagParams }>(
    '/admin/hashtags/:tag/ban',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Unban a hashtag (admin)',
        tags: ['Admin - Hashtags'],
      },
    },
    async (request: FastifyRequest<{ Params: HashtagParams }>, reply: FastifyReply) => {
      await defaultHashtagModerationService.unbanHashtag(request.params.tag, request.user.userId);
      return reply.status(204).send();
    }
  );

  app.get(
    '/admin/moderation/queue',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'List hashtag moderation queue entries enriched with author info (admin)',
        tags: ['Admin - Moderation'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = adminModerationQueueQuerySchema.parse(request.query);
      const result = await defaultHashtagModerationService.listModerationQueue(query);
      return reply.status(200).send(result);
    }
  );

  app.post<{ Params: { id: string } }>(
    '/admin/moderation/queue/:id/approve',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Approve/dismiss a moderation queue entry leaving content intact (admin)',
        tags: ['Admin - Moderation'],
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      await defaultHashtagModerationService.approveQueueEntry(request.params.id, request.user.userId);
      return reply.status(204).send();
    }
  );

  app.post<{ Params: { id: string } }>(
    '/admin/moderation/queue/:id/remove',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Remove content for a moderation queue entry (admin)',
        tags: ['Admin - Moderation'],
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      await defaultHashtagModerationService.removeQueueEntry(request.params.id, request.user.userId);
      return reply.status(204).send();
    }
  );
};
