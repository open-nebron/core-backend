import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { authenticateRequest } from '../../../auth/hook.js';
import {
  userIdParamSchema,
  followersQuerySchema,
  suggestionsQuerySchema,
} from '../validate.js';
import { defaultFollowService } from './service.js';
import { capture } from '../../../lib/analytics.js';
import { parseFollowSource } from '../../analytics/analytics.schema.js';
import {
  followStatusRateLimiter,
  followRequestsListRateLimiter,
} from '../../../plugins/rate-limit.js';

interface UserIdParams {
  userId: string;
}

interface PaginationQuery {
  limit?: number;
  before?: string;
}

export const followRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Static route MUST come before dynamic /users/:userId/*
  // 1. GET /users/me/suggestions?limit=10
  app.get<{ Querystring: { limit?: number } }>(
    '/users/me/suggestions',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get user follow suggestions',
        tags: ['Social - Follows'],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: { limit?: number } }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      const parsed = suggestionsQuerySchema.parse(request.query);
      const suggestions = await defaultFollowService.getSuggestions(viewerId, parsed.limit);
      return reply.status(200).send(suggestions);
    }
  );

  // 1b. GET /users/me/follow-requests?limit=30&before=<ISO>
  app.get<{ Querystring: PaginationQuery }>(
    '/users/me/follow-requests',
    {
      preHandler: [authenticateRequest, followRequestsListRateLimiter],
      schema: {
        description: 'List pending incoming follow requests for current user',
        tags: ['Social - Follows'],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
            before: { type: 'string' },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: PaginationQuery }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      const parsed = followersQuerySchema.parse(request.query);
      const res = await defaultFollowService.listIncomingRequests(viewerId, parsed.limit, parsed.before);
      return reply.status(200).send(res);
    }
  );

  // 1c. GET /users/me/follow-requests/sent?limit=30&before=<ISO>
  app.get<{ Querystring: PaginationQuery }>(
    '/users/me/follow-requests/sent',
    {
      preHandler: [authenticateRequest, followRequestsListRateLimiter],
      schema: {
        description: 'List pending outgoing follow requests sent by current user',
        tags: ['Social - Follows'],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
            before: { type: 'string' },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: PaginationQuery }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      const parsed = followersQuerySchema.parse(request.query);
      const res = await defaultFollowService.listOutgoingRequests(viewerId, parsed.limit, parsed.before);
      return reply.status(200).send(res);
    }
  );

  // 1d. POST /users/me/follow-requests/:id/approve
  app.post<{ Params: { id: string } }>(
    '/users/me/follow-requests/:id/approve',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Approve a pending incoming follow request',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1 } },
          required: ['id'],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      await defaultFollowService.approveFollowRequest(request.user.userId, request.params.id);
      return reply.status(204).send();
    }
  );

  // 1e. POST /users/me/follow-requests/:id/cancel
  app.post<{ Params: { id: string } }>(
    '/users/me/follow-requests/:id/cancel',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Silently cancel/deny a pending incoming follow request',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1 } },
          required: ['id'],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      await defaultFollowService.cancelFollowRequest(request.user.userId, request.params.id);
      return reply.status(204).send();
    }
  );

  // 1f. DELETE /users/me/follow-requests/:id
  app.delete<{ Params: { id: string } }>(
    '/users/me/follow-requests/:id',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Withdraw own pending outgoing follow request',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1 } },
          required: ['id'],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      await defaultFollowService.withdrawFollowRequest(request.user.userId, request.params.id);
      return reply.status(204).send();
    }
  );

  // 2. POST /users/:userId/follow
  app.post<{ Params: UserIdParams }>(
    '/users/:userId/follow',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Follow a user (or send follow request if target is private)',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string', minLength: 1 },
          },
          required: ['userId'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['requested'] },
              requestId: { type: 'string' },
            },
            required: ['status', 'requestId'],
          },
          204: {
            type: 'null',
            description: 'Successfully followed or already following',
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: UserIdParams }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      userIdParamSchema.parse(request.params);
      const targetUserId = request.params.userId;
      const followSource = parseFollowSource(request.headers['x-follow-source']);

      const result = await defaultFollowService.followUser(viewerId, targetUserId, followSource);
      if (result.status === 'requested') {
        return reply.status(200).send({ status: 'requested', requestId: result.requestId });
      }
      capture(viewerId, 'user_followed', { targetUserId, source: followSource });
      return reply.status(204).send();
    }
  );

  // 2b. GET /users/:userId/follow-status
  app.get<{ Params: UserIdParams }>(
    '/users/:userId/follow-status',
    {
      preHandler: [authenticateRequest, followStatusRateLimiter],
      schema: {
        description: 'Get follow and pending request status between viewer and target user',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: { userId: { type: 'string', minLength: 1 } },
          required: ['userId'],
        },
      },
    },
    async (request: FastifyRequest<{ Params: UserIdParams }>, reply: FastifyReply) => {
      userIdParamSchema.parse(request.params);
      const status = await defaultFollowService.getFollowStatus(
        request.user.userId,
        request.params.userId
      );
      return reply.status(200).send(status);
    }
  );

  // 3. DELETE /users/:userId/follow
  app.delete<{ Params: UserIdParams }>(
    '/users/:userId/follow',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Unfollow a user',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string', minLength: 1 },
          },
          required: ['userId'],
        },
        response: {
          204: {
            type: 'null',
            description: 'Successfully unfollowed or not following',
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: UserIdParams }>, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      userIdParamSchema.parse(request.params);
      const targetUserId = request.params.userId;

      await defaultFollowService.unfollowUser(viewerId, targetUserId);
      capture(viewerId, 'user_unfollowed', { targetUserId });
      return reply.status(204).send();
    }
  );

  // 4. GET /users/:userId/followers?limit=30&before=<ISO>
  app.get<{ Params: UserIdParams; Querystring: PaginationQuery }>(
    '/users/:userId/followers',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get followers of a user',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string', minLength: 1 },
          },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
            before: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: UserIdParams; Querystring: PaginationQuery }>,
      reply: FastifyReply
    ) => {
      const viewerId = request.user.userId;
      userIdParamSchema.parse(request.params);
      const parsedQuery = followersQuerySchema.parse(request.query);
      const targetUserId = request.params.userId;

      const followers = await defaultFollowService.getFollowers(
        viewerId,
        targetUserId,
        parsedQuery.limit,
        parsedQuery.before
      );

      return reply.status(200).send(followers);
    }
  );

  // 5. GET /users/:userId/following?limit=30&before=<ISO>
  app.get<{ Params: UserIdParams; Querystring: PaginationQuery }>(
    '/users/:userId/following',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get users followed by a user',
        tags: ['Social - Follows'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string', minLength: 1 },
          },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
            before: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Params: UserIdParams; Querystring: PaginationQuery }>,
      reply: FastifyReply
    ) => {
      const viewerId = request.user.userId;
      userIdParamSchema.parse(request.params);
      const parsedQuery = followersQuerySchema.parse(request.query);
      const targetUserId = request.params.userId;

      const following = await defaultFollowService.getFollowing(
        viewerId,
        targetUserId,
        parsedQuery.limit,
        parsedQuery.before
      );

      return reply.status(200).send(following);
    }
  );
};
