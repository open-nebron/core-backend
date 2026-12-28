import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../../auth/hook.js';
import { BadRequestError } from '../../utils/errors.js';
import {
  consumeProofJti,
  listUserConnections,
  normalizeProvider,
  removeUserConnection,
  upsertUserConnection,
  verifyZenuxsSocialProof,
} from './connections.service.js';

const verifySchema = z.object({
  proof: z.string().min(10).max(4096),
});

export const connectionsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // GET /me/connections - Authenticated user's verified social connections
  app.get(
    '/me/connections',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'List authenticated user verified social connections',
        tags: ['Connections'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const connections = await listUserConnections(request.user.userId);
      return { connections };
    }
  );

  // POST /me/connections/verify - Verify RS256 proof from Zenuxs Connect and persist badge
  app.post(
    '/me/connections/verify',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Verify RS256-signed social connection proof from Zenuxs Connect (JWKS) and save to profile',
        tags: ['Connections'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = verifySchema.parse(request.body ?? {});
      const { account, jti } = await verifyZenuxsSocialProof(body.proof);
      await consumeProofJti(jti);
      const connections = await upsertUserConnection(request.user.userId, account);
      return {
        connection: account,
        connections,
      };
    }
  );

  // DELETE /me/connections/:provider - Disconnect a social account
  app.delete(
    '/me/connections/:provider',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Disconnect a verified social connection from the authenticated user profile',
        tags: ['Connections'],
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const provider = normalizeProvider((request.params as { provider?: string })?.provider);
      if (!provider) {
        throw new BadRequestError('Unsupported social provider', 'unsupported_provider');
      }
      const connections = await removeUserConnection(request.user.userId, provider);
      return { ok: true, connections };
    }
  );

  // GET /users/:userId/connections - Public verified social badges for profile display
  app.get(
    '/users/:userId/connections',
    {
      schema: {
        description: 'Get public verified social connections for a user profile',
        tags: ['Connections'],
      },
    },
    async (request, reply) => {
      const userId = String((request.params as { userId?: string })?.userId || '').trim();
      if (!userId) {
        throw new BadRequestError('userId is required');
      }
      const connections = await listUserConnections(userId);
      reply.header('Cache-Control', 'public, max-age=60');
      return { connections };
    }
  );
};
