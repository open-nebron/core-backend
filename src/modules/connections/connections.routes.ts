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

import {
  activityFor, activityProvider, desktopGame, providers, linkActivity, setGame, setSharing, startActivity, unlinkActivity,
} from './activity.service.js';

const verifySchema = z.object({
  proof: z.string().min(10).max(4096),
});

export const connectionsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const auth = { preHandler: [authenticateRequest] };
  app.get('/me/activity/providers', auth, async () => providers());
  app.put('/me/activity/desktop', auth, async request => {
    const { title } = z.object({ title: z.string().trim().min(1).max(80).nullable() }).parse(request.body);
    await desktopGame(request.user.userId, title);
    return { ok: true };
  });
  app.post('/me/activity/connect', auth, async request => {
    const { provider } = z.object({ provider: activityProvider }).parse(request.body);
    return startActivity(request.user.userId, provider);
  });
  app.patch('/me/activity', auth, async request => {
    const { provider, enabled } = z.object({ provider: activityProvider, enabled: z.boolean() }).parse(request.body);
    await setSharing(request.user.userId, provider, enabled);
    return { ok: true };
  });
  app.put('/me/activity/game', auth, async request => {
    const { title } = z.object({ title: z.string().trim().min(1).max(80).nullable() }).parse(request.body);
    await setGame(request.user.userId, title);
    return { ok: true };
  });
  app.get('/users/:userId/activity', auth, async (request, reply) => {
    const { userId } = z.object({ userId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/) }).parse(request.params);
    reply.header('Cache-Control', 'private, no-store');
    return activityFor(userId, request.user.userId);
  });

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
      const { account, jti } = await verifyZenuxsSocialProof(body.proof, { userId: request.user.userId });
      await consumeProofJti(jti);
      if (account.provider === 'spotify' || account.provider === 'steam') {
        await linkActivity(request.user.userId, account.provider, jti!, account.externalId);
      }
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
      if (provider === 'spotify' || provider === 'steam') await unlinkActivity(request.user.userId, provider);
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
