import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getProfilesCollection } from '../../db/mongo.js';
import { createRedisRateLimiter } from '../../plugins/rate-limit.js';
import { InvalidInternalTokenError } from '../../utils/errors.js';
import { defaultCommentService } from '../social/comments/service.js';
import { defaultPostService } from '../social/posts/service.js';
import { createBotPresignedUpload, getS3Client, generateObjectKey } from '../../lib/r2.js';
import { profileService } from '../profiles/profile.service.js';
import { InternalService, defaultInternalService } from './internal.service.js';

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

const internalRateLimiter = createRedisRateLimiter({
  limit: 600,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:internal_api',
  keyGenerator: (req) =>
    (req.headers['x-internal-token'] as string | undefined) || req.ip || 'internal',
});

const followingIdsSchema = z.object({
  userId: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

const blockedIdsSchema = z.object({
  userId: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

const contentBatchSchema = z.object({
  postIds: z.array(z.string()).max(500).default([]),
  reelIds: z.array(z.string()).max(500).default([]),
  viewerId: z.string().optional(),
});

const usersBatchSchema = z.object({
  userIds: z.array(z.string()).max(500),
});

const viewableContentSchema = z.object({
  userId: z.string().min(1),
});

const trendingSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  excludeAuthorIds: z.array(z.string()).default([]),
  viewerId: z.string().optional(),
});

const recentImpressionsSchema = z.object({
  userId: z.string().min(1),
  sinceDays: z.coerce.number().int().min(1).max(90).default(7),
});

const contentByAuthorsSchema = z.object({
  authorIds: z.array(z.string()).max(1000),
  sinceDays: z.coerce.number().int().min(1).max(90).default(14),
  limit: z.coerce.number().int().min(1).max(300).default(100),
  viewerId: z.string().optional(),
});

const discoverySchema = z.object({
  excludeAuthorIds: z.array(z.string()).default([]),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  viewerId: z.string().optional(),
});

const recentlyGainedFollowersSchema = z.object({
  sinceDays: z.coerce.number().int().min(1).max(30).default(7),
  excludeUserIds: z.array(z.string()).default([]),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const keysStatusSchema = z.object({
  userIds: z.array(z.string().min(1)).max(500),
});

export function createInternalRoutes(service: InternalService = defaultInternalService): FastifyPluginAsync {
  return async (app: FastifyInstance) => {
    app.addHook('preHandler', async (request, reply) => {
      assertInternalToken(request);
      await internalRateLimiter(request, reply);
    });

    app.post(
      '/internal/users/following-ids',
      {
        schema: {
          description: 'List user IDs followed by the target user',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = followingIdsSchema.parse(request.body ?? {});
        const followingIds = await service.getFollowingIds(body.userId, body.limit);
        return { followingIds };
      }
    );

    app.post(
      '/internal/users/follower-ids',
      {
        schema: {
          description: 'List user IDs following the target user',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = followingIdsSchema.parse(request.body ?? {});
        const followerIds = await service.getFollowerIds(body.userId, body.limit);
        return { followerIds };
      }
    );

    app.post(
      '/internal/users/blocked-ids',
      {
        schema: {
          description: 'Union of users blocked by or blocking the target user',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = blockedIdsSchema.parse(request.body ?? {});
        const blockedIds = await service.getBlockedIds(body.userId, body.limit);
        return { blockedIds };
      }
    );

    app.post(
      '/internal/content/batch',
      {
        schema: {
          description: 'Batch fetch posts and reels with author privacy metadata',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = contentBatchSchema.parse(request.body ?? {});
        return service.getContentBatch(body.postIds, body.reelIds, body.viewerId);
      }
    );

    app.post(
      '/internal/users/batch',
      {
        schema: {
          description: 'Batch fetch user profile summaries for suggestions enrichment',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = usersBatchSchema.parse(request.body ?? {});
        const users = await service.getUsersBatch(body.userIds);
        return { users };
      }
    );

    app.post(
      '/internal/users/viewable-content',
      {
        schema: {
          description: 'Resolve author IDs whose private content is viewable by userId',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = viewableContentSchema.parse(request.body ?? {});
        const viewableAuthorIds = await service.getViewableContentAuthors(body.userId);
        return { viewableAuthorIds };
      }
    );

    app.post(
      '/internal/trending',
      {
        schema: {
          description: 'Fetch trending public posts and reels for recommendations fallback and blend',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = trendingSchema.parse(request.body ?? {});
        return service.getTrending(body.limit, body.excludeAuthorIds, body.viewerId);
      }
    );

    app.post(
      '/internal/analytics/recent-impressions',
      {
        schema: {
          description: 'Fetch postIds and reelIds already seen by a user within sinceDays',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = recentImpressionsSchema.parse(request.body ?? {});
        return service.getRecentImpressions(body.userId, body.sinceDays);
      }
    );

    app.post(
      '/internal/content/by-authors',
      {
        schema: {
          description: 'Batch fetch recent posts and reels authored by a list of userIds',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = contentByAuthorsSchema.parse(request.body ?? {});
        return service.getContentByAuthors(body.authorIds, body.sinceDays, body.limit, body.viewerId);
      }
    );

    app.post(
      '/internal/content/discovery',
      {
        schema: {
          description: 'Sample random public posts and reels for discovery blend',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = discoverySchema.parse(request.body ?? {});
        return service.getPublicDiscoveryContent(body.excludeAuthorIds, body.limit, body.viewerId);
      }
    );

    app.post(
      '/internal/users/recently-gained-followers',
      {
        schema: {
          description: 'List public users who gained the most followers in recent days',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = recentlyGainedFollowersSchema.parse(request.body ?? {});
        return service.getRecentlyGainedFollowers(
          body.sinceDays,
          body.excludeUserIds,
          body.limit
        );
      }
    );

    app.post(
      '/internal/keys/status',
      {
        schema: {
          description: 'Batch check published E2E device key presence for a list of users',
          tags: ['Internal'],
        },
      },
      async (request) => {
        const body = keysStatusSchema.parse(request.body ?? {});
        return service.getKeyStatusForUsers(body.userIds);
      }
    );

    app.post(
      '/internal/user-app/posts',
      {
        schema: {
          description: 'Create a feed post on behalf of a user via a delegated User App',
          tags: ['Internal'],
        },
      },
      async (request, reply) => {
        const body = z
          .object({
            authorId: z.string().min(1),
            body: z.string().min(1).max(500),
            imageKey: z.string().nullable().optional(),
            viaBotId: z.string().min(1),
            viaBotName: z.string().nullable().optional(),
          })
          .parse(request.body ?? {});

        const post = await defaultPostService.createPost(body.authorId, body.body, body.imageKey, {
          id: body.viaBotId,
          name: body.viaBotName ?? null,
        });
        return reply.status(201).send(post);
      }
    );

    app.post(
      '/internal/user-app/comments',
      {
        schema: {
          description: 'Create a comment on behalf of a user via a delegated User App',
          tags: ['Internal'],
        },
      },
      async (request, reply) => {
        const body = z
          .object({
            authorId: z.string().min(1),
            postId: z.string().min(1),
            body: z.string().min(1).max(300),
            parentCommentId: z.string().nullable().optional(),
            viaBotId: z.string().min(1),
            viaBotName: z.string().nullable().optional(),
          })
          .parse(request.body ?? {});

        const comment = await defaultCommentService.createComment(
          body.authorId,
          body.postId,
          body.body,
          body.parentCommentId,
          { id: body.viaBotId, name: body.viaBotName ?? null }
        );
        return reply.status(201).send(comment);
      }
    );

    app.post(
      '/internal/bot/upload-slot',
      {
        schema: {
          description: 'Create a presigned R2/MinIO upload URL + fileKey for a bot attachment',
          tags: ['Internal'],
        },
      },
      async (request, reply) => {
        const body = z
          .object({
            botId: z.string().min(1),
            filename: z.string().trim().min(1).max(160),
            contentType: z.string().trim().min(1).max(120).optional().default('application/octet-stream'),
            maxBytes: z.coerce.number().int().min(1).max(50 * 1024 * 1024).optional(),
          })
          .parse(request.body ?? {});

        const slot = await createBotPresignedUpload(
          body.botId,
          body.filename,
          body.contentType,
          body.maxBytes
        );
        return reply.status(201).send(slot);
      }
    );
  };
}

export const zenuxsSyncRoute: FastifyPluginAsync = async (app) => {
  app.post('/internal/profiles/sync-zenuxs', async (request, reply) => {
    const internalToken = (request.headers['x-internal-token'] as string | undefined) || '';
    const hmacSig = (request.headers['x-zenuxs-signature'] as string | undefined) || '';
    const hmacService = (request.headers['x-zenuxs-service'] as string | undefined) || '';
    const hmacTs = (request.headers['x-zenuxs-timestamp'] as string | undefined) || '';
    const hmacUser = (request.headers['x-zenuxs-user'] as string | undefined) || '';
    const secret = (process.env.ZENUXS_HMAC_SECRET || '').trim();

    let authorized = Boolean(internalToken && internalToken === env.INTERNAL_TOKEN);
    if (!authorized && hmacSig && hmacService && hmacTs && secret) {
      const rawBody = JSON.stringify(request.body ?? {});
      const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
      const expected = crypto
        .createHmac('sha256', secret)
        .update(`${hmacService}\n${hmacTs}\n${hmacUser}\n${bodyHash}`)
        .digest('hex');
      if (expected.length === hmacSig.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(hmacSig))) {
        authorized = true;
      }
    }
    if (!authorized) {
      throw new InvalidInternalTokenError();
    }

    const body = z
      .object({
        userId: z.string().optional(),
        zenuxsUserId: z.string().optional(),
        email: z.string().email().optional(),
        name: z.string().trim().max(100).optional(),
        avatarUrl: z.string().url().optional(),
        attribution: z
          .object({
            platform: z.string().trim().max(64).optional(),
            referrer: z.string().trim().max(160).optional(),
            inviteCode: z.string().trim().max(64).optional(),
            spaceId: z.string().trim().max(64).optional(),
            spaceName: z.string().trim().max(120).optional(),
          })
          .optional(),
      })
      .parse(request.body ?? {});

    const collection = getProfilesCollection();
    let profile = null;
    if (body.userId) {
      profile = await collection.findOne({ userId: body.userId });
    }
    if (!profile && body.email) {
      profile = await collection.findOne({ email: body.email.trim().toLowerCase() });
    }
    if (!profile && body.userId && body.email) {
      profile = await profileService.createProfileFromEvent(body.userId, body.email.trim().toLowerCase());
    }
    if (!profile) {
      return reply.status(404).send({ success: false, error: 'profile_not_found' });
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name && (!profile.name || profile.name !== body.name)) {
      patch.name = body.name;
    }

    // Write-once signup attribution (platform / referrer / invite / space)
    const pAny = profile as unknown as Record<string, unknown>;
    if (body.attribution) {
      if (body.attribution.platform && !pAny.signupPlatform) {
        patch.signupPlatform = body.attribution.platform;
      }
      if (body.attribution.referrer && !pAny.signupReferrer) {
        patch.signupReferrer = body.attribution.referrer;
      }
      if (body.attribution.inviteCode && !pAny.signupInviteCode) {
        patch.signupInviteCode = body.attribution.inviteCode;
      }
      if (body.attribution.spaceId && !pAny.signupSpaceId) {
        patch.signupSpaceId = body.attribution.spaceId;
      }
      if (body.attribution.spaceName && !pAny.signupSpaceName) {
        patch.signupSpaceName = body.attribution.spaceName;
      }
      if (!pAny.signupAttributedAt && (body.attribution.platform || body.attribution.inviteCode || body.attribution.spaceId)) {
        patch.signupAttributedAt = new Date();
      }
    }

    const lastSynced = (profile as unknown as { zenuxsSyncedAvatarUrl?: string }).zenuxsSyncedAvatarUrl || '';
    if (body.avatarUrl && (body.avatarUrl !== lastSynced || !profile.avatarKey)) {
      try {
        const imgRes = await fetch(body.avatarUrl);
        if (imgRes.ok) {
          const ctRaw = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
          const contentType =
            ctRaw === 'image/png' || ctRaw === 'image/webp' || ctRaw === 'image/jpeg'
              ? ctRaw
              : 'image/jpeg';
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length > 0 && buf.length <= env.MAX_AVATAR_BYTES) {
            const key = generateObjectKey(profile.userId, 'avatar', contentType);
            await getS3Client().send(
              new PutObjectCommand({
                Bucket: env.R2_BUCKET,
                Key: key,
                Body: buf,
                ContentType: contentType,
              })
            );
            patch.avatarKey = key;
            patch.zenuxsSyncedAvatarUrl = body.avatarUrl;
          }
        }
      } catch {
        // Best-effort avatar download
      }
    }

    await collection.updateOne({ userId: profile.userId }, { $set: patch });
    return reply.status(200).send({ success: true, userId: profile.userId });
  });
};

export const internalRoutes = createInternalRoutes();
