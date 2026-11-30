import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { authenticateRequest, requireAdmin } from '../../auth/hook.js';
import {
  adminListVerificationRequestsQuerySchema,
  rejectVerificationSchema,
  requestVerificationSchema,
  unverifyUserParamSchema,
  verificationRequestIdParamSchema,
} from './verification.schema.js';
import {
  defaultVerificationService,
  VerificationCooldownError,
} from './verification.service.js';

export const verificationRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.post(
    '/verification/request',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Submit an account verification request',
        tags: ['Verification'],
        body: {
          type: 'object',
          required: ['category', 'reason'],
          properties: {
            category: {
              type: 'string',
              enum: ['creator', 'brand', 'public_figure', 'journalist', 'government', 'other'],
            },
            reason: { type: 'string', minLength: 100, maxLength: 1000 },
            documentUrl: { type: ['string', 'null'] },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = requestVerificationSchema.parse(request.body);
      try {
        const created = await defaultVerificationService.requestVerification(request.user.userId, body);
        return reply.status(201).send(created);
      } catch (err) {
        if (err instanceof VerificationCooldownError) {
          return reply.status(429).send({
            retryAfterDays: err.retryAfterDays,
            error: {
              code: err.code,
              message: err.message,
            },
          });
        }
        throw err;
      }
    }
  );

  app.get(
    '/verification/status',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Get current verification status, pending request, and cooldown info',
        tags: ['Verification'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const status = await defaultVerificationService.getStatus(request.user.userId);
      return reply.status(200).send(status);
    }
  );

  app.delete(
    '/verification/request',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Cancel own pending verification request',
        tags: ['Verification'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      await defaultVerificationService.cancelPendingRequest(request.user.userId);
      return reply.status(204).send();
    }
  );

  app.get(
    '/admin/verification-requests',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'List verification requests enriched with requester profiles (admin)',
        tags: ['Admin - Verification'],
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'all'], default: 'pending' },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
            before: { type: 'string' },
            category: {
              type: 'string',
              enum: ['creator', 'brand', 'public_figure', 'journalist', 'government', 'other'],
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = adminListVerificationRequestsQuerySchema.parse(request.query);
      const result = await defaultVerificationService.listAdminRequests(query);
      return reply.status(200).send(result);
    }
  );

  app.get(
    '/admin/verification-requests/:id',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Get full verification request detail with requester profile and recent posts (admin)',
        tags: ['Admin - Verification'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = verificationRequestIdParamSchema.parse(request.params);
      const detail = await defaultVerificationService.getAdminRequestDetail(id);
      return reply.status(200).send(detail);
    }
  );

  app.post(
    '/admin/verification-requests/:id/approve',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Approve a pending verification request (admin)',
        tags: ['Admin - Verification'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = verificationRequestIdParamSchema.parse(request.params);
      const profile = await defaultVerificationService.approveRequest(id, request.user.userId);
      return reply.status(200).send(profile);
    }
  );

  app.post(
    '/admin/verification-requests/:id/reject',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Reject a pending verification request with reason (admin)',
        tags: ['Admin - Verification'],
        body: {
          type: 'object',
          required: ['reason'],
          properties: {
            reason: { type: 'string', minLength: 10, maxLength: 500 },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = verificationRequestIdParamSchema.parse(request.params);
      const { reason } = rejectVerificationSchema.parse(request.body);
      await defaultVerificationService.rejectRequest(id, request.user.userId, reason);
      return reply.status(204).send();
    }
  );

  app.delete(
    '/admin/users/:userId/verified',
    {
      preHandler: [requireAdmin],
      schema: {
        description: 'Remove verification status from a user profile (admin)',
        tags: ['Admin - Verification'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId } = unverifyUserParamSchema.parse(request.params);
      await defaultVerificationService.unverifyUser(userId, request.user.userId);
      return reply.status(204).send();
    }
  );
};
