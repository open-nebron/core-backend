import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authenticateRequest } from '../../auth/hook.js';
import {
  keysConsumeRateLimiter,
  keysGetRateLimiter,
  keysPublishRateLimiter,
  keysReplenishRateLimiter,
} from '../../plugins/rate-limit.js';
import {
  consumePreKeyBodySchema,
  defaultKeysService,
  keyStatusBodySchema,
  KeysService,
  publishKeysBodySchema,
  replenishKeysBodySchema,
} from './keys.service.js';

const KEYS_BODY_LIMIT_BYTES = 262144; // 256 KB for Kyber1024 + up to 100 one-time prekeys

export function buildKeysRoutes(service: KeysService = defaultKeysService): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    // POST /keys/publish
    app.post(
      '/keys/publish',
      {
        bodyLimit: KEYS_BODY_LIMIT_BYTES,
        preHandler: [authenticateRequest, keysPublishRateLimiter],
        schema: {
          description: 'Publish or republish Signal/PQXDH public key bundle for the current device',
          tags: ['Keys'],
          response: {
            204: { type: 'null' },
          },
        },
      },
      async (request, reply) => {
        const body = publishKeysBodySchema.parse(request.body ?? {});
        await service.publishKeys(request.user.userId, body);
        return reply.status(204).send();
      }
    );

    // GET /keys/me/devices
    app.get(
      '/keys/me/devices',
      {
        preHandler: [authenticateRequest, keysGetRateLimiter],
        schema: {
          description: 'List registered E2E encryption devices for the current user',
          tags: ['Keys'],
        },
      },
      async (request, reply) => {
        const result = await service.listOwnDevices(request.user.userId);
        return reply.status(200).send(result);
      }
    );

    // POST /keys/status
    app.post(
      '/keys/status',
      {
        preHandler: [authenticateRequest, keysGetRateLimiter],
        schema: {
          description: 'Batch check whether user IDs have published E2E encryption keys',
          tags: ['Keys'],
        },
      },
      async (request, reply) => {
        const body = keyStatusBodySchema.parse(request.body ?? {});
        const result = await service.getKeyStatusForUsers(body.userIds);
        return reply.status(200).send(result);
      }
    );

    // GET /keys/:userId
    app.get<{ Params: { userId: string } }>(
      '/keys/:userId',
      {
        preHandler: [authenticateRequest, keysGetRateLimiter],
        schema: {
          description: 'Fetch public key bundles for all registered devices of a user',
          tags: ['Keys'],
          params: {
            type: 'object',
            required: ['userId'],
            properties: {
              userId: { type: 'string' },
            },
          },
        },
      },
      async (request, reply) => {
        const result = await service.getKeysForUser(request.params.userId);
        return reply.status(200).send(result);
      }
    );

    // POST /keys/:userId/:deviceId/prekey-consumed
    app.post<{ Params: { userId: string; deviceId: string } }>(
      '/keys/:userId/:deviceId/prekey-consumed',
      {
        preHandler: [authenticateRequest, keysConsumeRateLimiter],
        schema: {
          description: 'Atomically mark and remove a consumed one-time prekey from a device pool',
          tags: ['Keys'],
          params: {
            type: 'object',
            required: ['userId', 'deviceId'],
            properties: {
              userId: { type: 'string' },
              deviceId: { type: 'string' },
            },
          },
          response: {
            204: { type: 'null' },
          },
        },
      },
      async (request, reply) => {
        const body = consumePreKeyBodySchema.parse(request.body ?? {});
        await service.consumePreKey(
          request.params.userId,
          request.params.deviceId,
          body.preKeyId
        );
        return reply.status(204).send();
      }
    );

    // POST /keys/replenish
    app.post(
      '/keys/replenish',
      {
        bodyLimit: KEYS_BODY_LIMIT_BYTES,
        preHandler: [authenticateRequest, keysReplenishRateLimiter],
        schema: {
          description: 'Append additional one-time prekeys to an existing device key bundle',
          tags: ['Keys'],
          response: {
            204: { type: 'null' },
          },
        },
      },
      async (request, reply) => {
        const body = replenishKeysBodySchema.parse(request.body ?? {});
        await service.replenishKeys(request.user.userId, body);
        return reply.status(204).send();
      }
    );

    // DELETE /keys/devices/:deviceId
    app.delete<{ Params: { deviceId: string } }>(
      '/keys/devices/:deviceId',
      {
        preHandler: [authenticateRequest, keysPublishRateLimiter],
        schema: {
          description: 'Remove/unlink a registered E2E encryption device',
          tags: ['Keys'],
          params: {
            type: 'object',
            required: ['deviceId'],
            properties: {
              deviceId: { type: 'string' },
            },
          },
          response: {
            204: { type: 'null' },
          },
        },
      },
      async (request, reply) => {
        await service.removeDevice(request.user.userId, request.params.deviceId);
        return reply.status(204).send();
      }
    );
  };
}

export const keysRoutes: FastifyPluginAsync = buildKeysRoutes();
