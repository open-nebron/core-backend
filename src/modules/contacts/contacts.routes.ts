import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authenticateRequest } from '../../auth/hook.js';
import { createRedisRateLimiter } from '../../plugins/rate-limit.js';
import { BadRequestError } from '../../utils/errors.js';
import {
  ContactsService,
  defaultContactsService,
  inviteRequestSchema,
  MAX_CONTACT_CSV_BYTES,
} from './contacts.service.js';

const contactsUploadRateLimiter = createRedisRateLimiter({
  limit: 3,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:contacts_upload',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const contactsInviteRateLimiter = createRedisRateLimiter({
  limit: 20,
  windowSeconds: 86400,
  keyPrefix: 'ratelimit:contacts_invite',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const contactsReadRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:contacts_read',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

const inviteAcceptRateLimiter = createRedisRateLimiter({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:invites_accept',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

export function buildContactsRoutes(
  service: ContactsService = defaultContactsService
): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    await app.register(multipart, {
      limits: {
        fileSize: MAX_CONTACT_CSV_BYTES,
        files: 1,
      },
    });

    // POST /contacts/upload
    app.post(
      '/contacts/upload',
      {
        preHandler: [authenticateRequest, contactsUploadRateLimiter],
        schema: {
          description: 'Upload a contacts CSV file (<= 5MB, <= 5000 rows) to find friends',
          tags: ['Contacts'],
        },
      },
      async (request, reply) => {
        let filePart;
        try {
          filePart = await request.file();
        } catch (err: any) {
          if (err?.code === 'FST_REQ_FILE_TOO_LARGE') {
            throw new BadRequestError('CSV file must not exceed 5MB', 'file_too_large');
          }
          throw new BadRequestError(err?.message || 'Multipart CSV upload required', 'invalid_csv');
        }

        if (!filePart) {
          throw new BadRequestError('CSV file field is required', 'invalid_csv');
        }

        let buf: Buffer;
        try {
          buf = await filePart.toBuffer();
        } catch (err: any) {
          if (err?.code === 'FST_REQ_FILE_TOO_LARGE' || err?.statusCode === 413) {
            throw new BadRequestError('CSV file must not exceed 5MB', 'file_too_large');
          }
          throw err;
        }

        const result = await service.uploadContactsCsv(request.user.userId, buf);
        return reply.status(200).send(result);
      }
    );

    // GET /contacts/uploads/latest
    app.get(
      '/contacts/uploads/latest',
      {
        preHandler: [authenticateRequest, contactsReadRateLimiter],
        schema: {
          description: 'Get last contact sync timestamp and summary for the current user',
          tags: ['Contacts'],
        },
      },
      async (request, reply) => {
        const status = await service.getLatestUpload(request.user.userId);
        return reply.status(200).send(status);
      }
    );

    // POST /contacts/invite
    app.post(
      '/contacts/invite',
      {
        preHandler: [authenticateRequest, contactsInviteRateLimiter],
        schema: {
          description: 'Send email invites to unmatched contacts (20/day limit)',
          tags: ['Contacts'],
        },
      },
      async (request, reply) => {
        const body = inviteRequestSchema.parse(request.body ?? {});
        const result = await service.sendInvites(request.user.userId, body.emails);
        return reply.status(200).send(result);
      }
    );

    // GET /contacts/invites
    app.get(
      '/contacts/invites',
      {
        preHandler: [authenticateRequest, contactsReadRateLimiter],
        schema: {
          description: 'List contact invitations sent by the authenticated user',
          tags: ['Contacts'],
        },
      },
      async (request, reply) => {
        const invites = await service.listInvites(request.user.userId);
        return reply.status(200).send({ invites });
      }
    );

    // POST /invites/accept/:code
    app.post<{ Params: { code: string } }>(
      '/invites/accept/:code',
      {
        preHandler: [authenticateRequest, inviteAcceptRateLimiter],
        schema: {
          description: 'Accept an invitation code during signup and link referral to inviter',
          tags: ['Contacts'],
        },
      },
      async (request, reply) => {
        await service.acceptInvite(request.user.userId, request.params.code);
        return reply.status(204).send();
      }
    );
  };
}

export const contactsRoutes: FastifyPluginAsync = buildContactsRoutes();
