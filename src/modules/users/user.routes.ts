import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { authenticateRequest } from '../../auth/hook.js';
import {
  userSearchRateLimiter,
  userGetRateLimiter,
  userQrRateLimiter,
  internalResolveUsernamesRateLimiter,
} from '../../plugins/rate-limit.js';
import {
  getProfilesCollection,
  getFollowsCollection,
  getPostsCollection,
  getReelsCollection,
  getStoriesCollection,
  getSavedPostsCollection,
  getSavedReelsCollection,
  getSavedCommentsCollection,
  type ProfileDocument,
  DEFAULT_PRIVACY,
} from '../../db/mongo.js';
import { BadRequestError, NotFoundError, BlockedError, ForbiddenError, PrivateAccountError } from '../../utils/errors.js';
import { getUserQrPng, type QrSize } from './qr.service.js';
import { computePublicUrl } from '../../lib/r2.js';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../db/redis.js';
import { resolvePremiumFields } from '../profiles/profile.service.js';
import { REEL_VIEWS_BUFFER_KEY } from '../../jobs/reel-jobs.js';
import { getBlockedUserIds, isBlockedPair } from '../social/block-filter.js';
import { defaultAnalyticsService } from '../analytics/analytics.service.js';
import { resolveProfilePresence } from './presence-privacy.js';
import {
  canViewPrivateContent,
  getViewerRelationToTarget,
} from '../privacy/visibility.js';

interface SearchUsersQuery {
  q?: string;
  limit?: string | number;
}

interface ByUsernameParams {
  username: string;
}

interface ByUserIdParams {
  userId: string;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function authenticateUserOrInternal(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const incoming = request.headers['x-internal-token'];
  if (incoming && incoming === env.INTERNAL_TOKEN) {
    return;
  }
  return authenticateRequest(request, reply);
}

async function verifyInternalToken(request: FastifyRequest): Promise<void> {
  const incoming = request.headers['x-internal-token'];
  if (!incoming || incoming !== env.INTERNAL_TOKEN) {
    throw new ForbiddenError('Invalid internal token', 'forbidden');
  }
}

async function computeUserStats(
  targetUserId: string,
  viewerId: string | undefined,
  isSelf: boolean
) {
  const collection = getProfilesCollection();
  const doc = await collection.findOne({ userId: targetUserId });
  if (!doc) {
    throw new NotFoundError(`User with ID '${targetUserId}' not found`);
  }

  if (!isSelf && viewerId) {
    const blocked = await isBlockedPair(viewerId, targetUserId);
    if (blocked) {
      throw new BlockedError();
    }
  }

  if (!isSelf && doc.isPrivate) {
    const allowed = await canViewPrivateContent(viewerId, targetUserId);
    if (!allowed) {
      throw new PrivateAccountError();
    }
  }

  const [postAgg, reelAgg, storiesDocs] = await Promise.all([
    getPostsCollection()
      .aggregate<{ postCount: number; totalLikes: number; totalShares: number; totalSaves: number }>([
        { $match: { authorId: targetUserId, deleted: false } },
        {
          $group: {
            _id: null,
            postCount: { $sum: 1 },
            totalLikes: { $sum: { $ifNull: ['$likeCount', 0] } },
            totalShares: { $sum: { $ifNull: ['$shareCount', 0] } },
            totalSaves: { $sum: { $ifNull: ['$saveCount', 0] } },
          },
        },
      ])
      .toArray(),
    getReelsCollection()
      .find(
        { authorId: targetUserId, deleted: false },
        { projection: { _id: 1, likeCount: 1, viewCount: 1, shareCount: 1, saveCount: 1 } }
      )
      .toArray(),
    getStoriesCollection()
      .find({ authorId: targetUserId }, { projection: { viewerCount: 1, viewers: 1 } })
      .toArray(),
  ]);

  let bufferedViewsTotal = 0;
  if (reelAgg.length > 0) {
    try {
      const redis = getRedisClient();
      if (typeof (redis as any).hmget === 'function') {
        const vals = await redis.hmget(
          REEL_VIEWS_BUFFER_KEY,
          ...reelAgg.map((r) => r._id.toString())
        );
        for (const v of vals ?? []) {
          const n = Number.parseInt(v ?? '0', 10);
          if (Number.isFinite(n) && n > 0) bufferedViewsTotal += n;
        }
      }
    } catch {
      // Ignore Redis buffer fallback error
    }
  }

  const pStats = postAgg[0] ?? { postCount: 0, totalLikes: 0, totalShares: 0, totalSaves: 0 };
  let reelLikes = 0;
  let reelViews = 0;
  let reelShares = 0;
  let reelSaves = 0;
  for (const r of reelAgg) {
    reelLikes += r.likeCount ?? 0;
    reelViews += r.viewCount ?? 0;
    reelShares += r.shareCount ?? 0;
    reelSaves += r.saveCount ?? 0;
  }

  let storyViews = 0;
  for (const st of storiesDocs) {
    storyViews += st.viewerCount ?? (Array.isArray(st.viewers) ? st.viewers.length : 0);
  }

  const privacy = doc.privacy || DEFAULT_PRIVACY;
  const includeOnline =
    isSelf || privacy.showOnlineStatus === 'everyone' || privacy.showOnlineStatus === 'contacts';
  const includeLastSeen =
    isSelf || privacy.showLastSeen === 'everyone' || privacy.showLastSeen === 'contacts';

  const result: Record<string, unknown> = {
    userId: doc.userId,
    postCount: pStats.postCount > 0 ? pStats.postCount : doc.postCount ?? 0,
    reelCount: reelAgg.length,
    totalLikesReceived: pStats.totalLikes + reelLikes,
    totalViewsReceived: reelViews + bufferedViewsTotal + storyViews,
    followerCount: doc.followerCount ?? 0,
    followingCount: doc.followingCount ?? 0,
  };

  if (includeOnline && doc.online !== undefined) {
    result.online = doc.online;
  }
  if (includeLastSeen && doc.lastSeenAt !== undefined) {
    result.lastSeenAt =
      doc.lastSeenAt === null
        ? null
        : doc.lastSeenAt instanceof Date
          ? doc.lastSeenAt.toISOString()
          : new Date(doc.lastSeenAt).toISOString();
  }

  if (isSelf) {
    const [savedPostsCount, savedReelsCount, savedCommentsCount] = await Promise.all([
      getSavedPostsCollection().countDocuments({ userId: targetUserId }),
      getSavedReelsCollection().countDocuments({ userId: targetUserId }),
      getSavedCommentsCollection().countDocuments({ userId: targetUserId }),
    ]);
    result.savedCount = savedPostsCount + savedReelsCount + savedCommentsCount;
    result.totalSharesReceived = pStats.totalShares + reelShares;
    result.totalSavesReceived = pStats.totalSaves + reelSaves;
    result.privacy = privacy;
  }

  return result;
}

export const userRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // GET /users/me/stats (own full stats)
  app.get(
    '/users/me/stats',
    {
      preHandler: [authenticateRequest, userGetRateLimiter],
      schema: {
        description: 'Get aggregate public + private stats for authenticated user',
        tags: ['Users'],
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const stats = await computeUserStats(request.user.userId, request.user.userId, true);
      return reply.status(200).send(stats);
    }
  );

  // GET /users/:userId/stats (privacy-respecting public stats)
  app.get<{ Params: ByUserIdParams }>(
    '/users/:userId/stats',
    {
      preHandler: [authenticateRequest, userGetRateLimiter],
      schema: {
        description: 'Get aggregate public stats for a user respecting privacy and blocks',
        tags: ['Users'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
          },
          required: ['userId'],
        },
      },
    },
    async (request: FastifyRequest<{ Params: ByUserIdParams }>, reply: FastifyReply) => {
      const targetUserId = (request.params.userId || '').trim();
      const viewerId = request.user.userId;
      const stats = await computeUserStats(targetUserId, viewerId, viewerId === targetUserId);
      return reply.status(200).send(stats);
    }
  );
  // 1. GET /users/search?q=<string>&limit=20
  app.get<{ Querystring: SearchUsersQuery }>(
    '/users/search',
    {
      preHandler: [authenticateRequest, userSearchRateLimiter],
      schema: {
        description: 'Search users by username or display name prefix',
        tags: ['Users'],
        querystring: {
          type: 'object',
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 50 },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
          required: ['q'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              users: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    userId: { type: 'string' },
                    username: { type: 'string' },
                    name: { type: 'string', nullable: true },
                    avatarUrl: { type: 'string', nullable: true },
                    verified: { type: 'boolean' },
                    isPrivate: { type: 'boolean' },
                    followerCount: { type: 'integer' },
                    isFollowingViewer: { type: 'boolean' },
                    isFollowedByViewer: { type: 'boolean' },
                  },
                  required: ['userId', 'username'],
                },
              },
            },
            required: ['users'],
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: SearchUsersQuery }>, reply: FastifyReply) => {
      const rawQ = request.query.q || '';
      const trimmed = rawQ.trim().toLowerCase();

      if (!trimmed || trimmed.length === 0) {
        return reply.status(200).send({ users: [] });
      }

      const rawLimit = Number(request.query.limit);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 20;

      const escaped = escapeRegex(trimmed);
      const regex = new RegExp(escaped, 'i');

      const collection = getProfilesCollection();
      const docs = await collection
        .find({
          $or: [
            { username: { $regex: regex } },
            { name: { $regex: regex } },
          ],
        })
        .limit(limit * 2)
        .toArray();

      // Rank prefix matches above mid-string matches
      docs.sort((a: ProfileDocument, b: ProfileDocument) => {
        const aPrefix =
          a.username.toLowerCase().startsWith(trimmed) ||
          Boolean(a.name && a.name.toLowerCase().startsWith(trimmed));
        const bPrefix =
          b.username.toLowerCase().startsWith(trimmed) ||
          Boolean(b.name && b.name.toLowerCase().startsWith(trimmed));
        if (aPrefix === bPrefix) return 0;
        return aPrefix ? -1 : 1;
      });

      const viewerId = request.user?.userId;
      let candidateDocs = docs;

      if (viewerId) {
        const candidateIds = docs.map((d) => d.userId);
        const blockedIds = await getBlockedUserIds(viewerId, candidateIds);
        candidateDocs = docs.filter((d) => !blockedIds.has(d.userId));
      }

      const selectedDocs = candidateDocs.slice(0, limit);
      const selectedUserIds = selectedDocs.map((d) => d.userId);

      let followingViewerSet = new Set<string>();
      let followedByViewerSet = new Set<string>();
      if (viewerId && selectedUserIds.length > 0) {
        const [followersDocs, followingDocs] = await Promise.all([
          getFollowsCollection()
            .find({ followerId: { $in: selectedUserIds }, followingId: viewerId })
            .toArray(),
          getFollowsCollection()
            .find({ followerId: viewerId, followingId: { $in: selectedUserIds } })
            .toArray(),
        ]);
        followingViewerSet = new Set(followersDocs.map((d) => d.followerId));
        followedByViewerSet = new Set(followingDocs.map((d) => d.followingId));
      }

      const users = selectedDocs.map((doc: ProfileDocument) => ({
        userId: doc.userId,
        username: doc.username,
        name: doc.name ?? null,
        avatarUrl: computePublicUrl(doc.avatarKey, doc.updatedAt),
        verified: Boolean(doc.verified),
        isPrivate: Boolean(doc.isPrivate),
        followerCount: doc.followerCount ?? 0,
        isFollowingViewer: followingViewerSet.has(doc.userId),
        isFollowedByViewer: followedByViewerSet.has(doc.userId),
      }));

      return reply.status(200).send({ users });
    }
  );

  // 2. GET /users/by-username/:username
  app.get<{ Params: ByUsernameParams }>(
    '/users/by-username/:username',
    {
      preHandler: [authenticateRequest, userGetRateLimiter],
      schema: {
        description: 'Fetch user public profile summary by username',
        tags: ['Users'],
        params: {
          type: 'object',
          properties: {
            username: { type: 'string' },
          },
          required: ['username'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              userId: { type: 'string' },
              username: { type: 'string' },
              name: { type: 'string', nullable: true },
              avatarUrl: { type: 'string', nullable: true },
              verified: { type: 'boolean' },
              verificationCategory: { type: 'string', nullable: true },
              isPrivate: { type: 'boolean' },
              bannerUrl: { type: 'string', nullable: true },
              bio: { type: 'string', nullable: true },
              about: { type: 'string', nullable: true },
              link: { type: 'string', nullable: true },
              followerCount: { type: 'integer' },
              followingCount: { type: 'integer' },
              postCount: { type: 'integer' },
              isFollowingViewer: { type: 'boolean' },
              isFollowedByViewer: { type: 'boolean' },
              isFollowingTarget: { type: 'boolean' },
              hasPendingRequest: { type: 'boolean' },
              pendingRequestId: { type: 'string', nullable: true },
              premiumPlan: { type: 'string', enum: ['free', 'crystel_lite', 'crystel'] },
              premiumUntil: { type: 'string', nullable: true },
              premiumBadgeLabel: { type: 'string', nullable: true },
              premiumBadgeColor: { type: 'string', nullable: true },
              driveBoostGb: { type: 'number' },
              includedBoosts: { type: 'number' },
              connectedAccounts: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    provider: { type: 'string' },
                    externalId: { type: 'string' },
                    username: { type: 'string' },
                    name: { type: 'string', nullable: true },
                    avatar: { type: 'string', nullable: true },
                    count: { type: 'number', nullable: true },
                    countLabel: { type: 'string' },
                    profileUrl: { type: 'string', nullable: true },
                    verified: { type: 'boolean' },
                    connectedAt: { type: 'string' },
                    verifiedAt: { type: 'string' },
                  },
                },
              },
              createdAt: { type: 'string' },
            },
            required: ['userId', 'username'],
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: ByUsernameParams }>, reply: FastifyReply) => {
      const username = (request.params.username || '').trim().toLowerCase();
      const collection = getProfilesCollection();
      const doc = await collection.findOne({ username });

      if (!doc) {
        throw new NotFoundError(`User with username '${username}' not found`);
      }

      const viewerId = request.user?.userId;
      if (viewerId) {
        const isBlocked = await isBlockedPair(viewerId, doc.userId);
        if (isBlocked) {
          throw new BlockedError();
        }
      }

      const relation = await getViewerRelationToTarget(viewerId, doc.userId);
      const canView = await canViewPrivateContent(viewerId, doc.userId);
      const isSelf = Boolean(viewerId && viewerId === doc.userId);
      const presence = await resolveProfilePresence({
        targetUserId: doc.userId,
        viewerId,
        presenceVisibility: doc.presenceVisibility,
        isBlocked: false,
        isFollowingViewer: relation.isFollowedBy,
        isFollowedByViewer: relation.isFollowing,
      });

      if (doc.isPrivate && !canView) {
        return reply.status(200).send({
          userId: doc.userId,
          username: doc.username,
          name: doc.name ?? null,
          avatarUrl: computePublicUrl(doc.avatarKey, doc.updatedAt),
          verified: Boolean(doc.verified),
          isPrivate: true,
          presence,
          followerCount: doc.followerCount ?? 0,
          followingCount: doc.followingCount ?? 0,
          isFollowingViewer: relation.isFollowedBy,
          isFollowedByViewer: false,
          isFollowingTarget: false,
          hasPendingRequest: relation.hasPendingRequest,
          pendingRequestId: relation.pendingRequestId,
          ...resolvePremiumFields(doc),
          connectedAccounts: Array.isArray(doc.connectedAccounts) ? doc.connectedAccounts : [],
        });
      }

      return reply.status(200).send({
        userId: doc.userId,
        username: doc.username,
        name: doc.name ?? null,
        avatarUrl: computePublicUrl(doc.avatarKey, doc.updatedAt),
        verified: Boolean(doc.verified),
        verificationCategory: doc.verificationCategory ?? null,
        isPrivate: Boolean(doc.isPrivate),
        presence,
        ...(isSelf ? { presenceVisibility: doc.presenceVisibility ?? 'everyone' } : {}),
        bannerUrl: computePublicUrl(doc.bannerKey, doc.updatedAt),
        bio: doc.bio ?? null,
        about: doc.about ?? null,
        link: doc.link ?? null,
        followerCount: doc.followerCount ?? 0,
        followingCount: doc.followingCount ?? 0,
        postCount: doc.postCount ?? 0,
        isFollowingViewer: relation.isFollowedBy,
        isFollowedByViewer: relation.isFollowing,
        isFollowingTarget: relation.isFollowing,
        hasPendingRequest: relation.hasPendingRequest,
        pendingRequestId: relation.pendingRequestId,
        ...resolvePremiumFields(doc),
        connectedAccounts: Array.isArray(doc.connectedAccounts) ? doc.connectedAccounts : [],
        createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : new Date(doc.createdAt).toISOString(),
      });
    }
  );

  // 3. GET /users/:userId
  app.get<{ Params: ByUserIdParams }>(
    '/users/:userId',
    {
      preHandler: [authenticateUserOrInternal, userGetRateLimiter],
      schema: {
        description: 'Fetch public profile by userId',
        tags: ['Users'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
          },
          required: ['userId'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              userId: { type: 'string' },
              username: { type: 'string' },
              name: { type: 'string', nullable: true },
              avatarUrl: { type: 'string', nullable: true },
              verified: { type: 'boolean' },
              verificationCategory: { type: 'string', nullable: true },
              isPrivate: { type: 'boolean' },
              bannerUrl: { type: 'string', nullable: true },
              bio: { type: 'string', nullable: true },
              about: { type: 'string', nullable: true },
              link: { type: 'string', nullable: true },
              messageRequestPolicy: { type: 'string', enum: ['everyone', 'known', 'nobody'] },
              followerCount: { type: 'integer' },
              followingCount: { type: 'integer' },
              postCount: { type: 'integer' },
              isFollowingViewer: { type: 'boolean' },
              isFollowedByViewer: { type: 'boolean' },
              isFollowingTarget: { type: 'boolean' },
              hasPendingRequest: { type: 'boolean' },
              pendingRequestId: { type: 'string', nullable: true },
              online: { type: 'boolean' },
              lastSeenAt: { type: 'string', nullable: true },
              language: { type: 'string' },
              focus_auto_reply: { type: 'string', nullable: true },
              focus_auto_reply_enabled: { type: 'boolean' },
              privacy: {
                type: 'object',
                properties: {
                  showOnlineStatus: { type: 'string', enum: ['everyone', 'contacts', 'nobody'] },
                  showLastSeen: { type: 'string', enum: ['everyone', 'contacts', 'nobody'] },
                  sendReadReceipts: { type: 'boolean' },
                },
              },
              premiumPlan: { type: 'string', enum: ['free', 'crystel_lite', 'crystel'] },
              premiumUntil: { type: 'string', nullable: true },
              premiumBadgeLabel: { type: 'string', nullable: true },
              premiumBadgeColor: { type: 'string', nullable: true },
              driveBoostGb: { type: 'number' },
              includedBoosts: { type: 'number' },
              connectedAccounts: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    provider: { type: 'string' },
                    externalId: { type: 'string' },
                    username: { type: 'string' },
                    name: { type: 'string', nullable: true },
                    avatar: { type: 'string', nullable: true },
                    count: { type: 'number', nullable: true },
                    countLabel: { type: 'string' },
                    profileUrl: { type: 'string', nullable: true },
                    verified: { type: 'boolean' },
                    connectedAt: { type: 'string' },
                    verifiedAt: { type: 'string' },
                  },
                },
              },
              createdAt: { type: 'string' },
            },
            required: ['userId', 'username'],
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: ByUserIdParams }>, reply: FastifyReply) => {
      const userId = (request.params.userId || '').trim();
      const collection = getProfilesCollection();
      const doc = await collection.findOne({ userId });

      if (!doc) {
        throw new NotFoundError(`User with ID '${userId}' not found`);
      }

      const viewerId = request.user?.userId;
      const isSelf = Boolean(viewerId && viewerId === doc.userId);
      const isInternal = Boolean(
        request.headers['x-internal-token'] && request.headers['x-internal-token'] === env.INTERNAL_TOKEN
      );

      const relation = await getViewerRelationToTarget(viewerId, doc.userId);
      const canView = isInternal || (await canViewPrivateContent(viewerId, doc.userId));
      const isBlocked =
        !isInternal && viewerId && !isSelf
          ? await isBlockedPair(viewerId, doc.userId)
          : false;
      const presence = await resolveProfilePresence({
        targetUserId: doc.userId,
        viewerId: isInternal ? doc.userId : viewerId,
        presenceVisibility: doc.presenceVisibility,
        isBlocked,
        isFollowingViewer: relation.isFollowedBy,
        isFollowedByViewer: relation.isFollowing,
      });

      if (doc.isPrivate && !canView) {
        return reply.status(200).send({
          userId: doc.userId,
          username: doc.username,
          name: doc.name ?? null,
          avatarUrl: computePublicUrl(doc.avatarKey, doc.updatedAt),
          verified: Boolean(doc.verified),
          isPrivate: true,
          presence,
          followerCount: doc.followerCount ?? 0,
          followingCount: doc.followingCount ?? 0,
          isFollowingViewer: relation.isFollowedBy,
          isFollowedByViewer: false,
          isFollowingTarget: false,
          hasPendingRequest: relation.hasPendingRequest,
          pendingRequestId: relation.pendingRequestId,
        });
      }

      const privacy = doc.privacy || DEFAULT_PRIVACY;

      // Privacy checks for online status:
      // if viewer sees showOnlineStatus = 'nobody' -> don't include online
      // (contacts rule deferred — needs follow system; treat 'contacts' as 'everyone' for now)
      // TODO: When follow/contacts system is implemented, check if viewer is in user's contacts for 'contacts' rule
      let includeOnline = isSelf || isInternal;
      if (!includeOnline) {
        if (privacy.showOnlineStatus === 'everyone' || privacy.showOnlineStatus === 'contacts') {
          includeOnline = true;
        }
      }

      // Privacy checks for last seen:
      // if viewer sees showLastSeen = 'nobody' -> don't include lastSeenAt
      // (contacts rule deferred — needs follow system; treat 'contacts' as 'everyone' for now)
      // TODO: When follow/contacts system is implemented, check if viewer is in user's contacts for 'contacts' rule
      let includeLastSeen = isSelf || isInternal;
      if (!includeLastSeen) {
        if (privacy.showLastSeen === 'everyone' || privacy.showLastSeen === 'contacts') {
          includeLastSeen = true;
        }
      }

      const responseObj: Record<string, unknown> = {
        userId: doc.userId,
        username: doc.username,
        name: doc.name ?? null,
        avatarUrl: computePublicUrl(doc.avatarKey, doc.updatedAt),
        verified: Boolean(doc.verified),
        verificationCategory: doc.verificationCategory ?? null,
        isPrivate: Boolean(doc.isPrivate),
        presence,
        bannerUrl: computePublicUrl(doc.bannerKey, doc.updatedAt),
        bio: doc.bio ?? null,
        about: doc.about ?? null,
        link: doc.link ?? null,
        messageRequestPolicy: doc.messageRequestPolicy || 'known',
        ...resolvePremiumFields(doc),
        connectedAccounts: Array.isArray(doc.connectedAccounts) ? doc.connectedAccounts : [],
        createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : new Date(doc.createdAt).toISOString(),
      };

      if (isSelf || isInternal) {
        responseObj.privacy = privacy;
        responseObj.presenceVisibility = doc.presenceVisibility ?? 'everyone';
        responseObj.language = doc.language || env.DEFAULT_LANGUAGE;
        responseObj.focus_auto_reply = doc.focus_auto_reply ?? null;
        responseObj.focus_auto_reply_enabled = Boolean(doc.focus_auto_reply_enabled);
      }

      if (includeOnline && doc.online !== undefined) {
        responseObj.online = doc.online;
      }

      if (includeLastSeen && doc.lastSeenAt !== undefined) {
        responseObj.lastSeenAt =
          doc.lastSeenAt === null
            ? null
            : doc.lastSeenAt instanceof Date
            ? doc.lastSeenAt.toISOString()
            : new Date(doc.lastSeenAt).toISOString();
      }

      let isFollowingViewer = false;
      let isFollowedByViewer = false;
      if (viewerId && viewerId !== doc.userId) {
        const [f1, f2] = await Promise.all([
          getFollowsCollection().findOne({ followerId: doc.userId, followingId: viewerId }),
          getFollowsCollection().findOne({ followerId: viewerId, followingId: doc.userId }),
        ]);
        isFollowingViewer = !!f1;
        isFollowedByViewer = !!f2;
      }

      responseObj.followerCount = doc.followerCount ?? 0;
      responseObj.followingCount = doc.followingCount ?? 0;
      responseObj.postCount = doc.postCount ?? 0;
      responseObj.isFollowingViewer = isFollowingViewer;
      responseObj.isFollowedByViewer = isFollowedByViewer;
      responseObj.isFollowingTarget = isFollowedByViewer;
      responseObj.hasPendingRequest = relation.hasPendingRequest;
      responseObj.pendingRequestId = relation.pendingRequestId;

      if (!isInternal && viewerId && viewerId !== doc.userId) {
        try {
          await defaultAnalyticsService.recordProfileVisit(viewerId, doc.userId);
        } catch {
          // Best-effort non-blocking profile visit tracking
        }
      }

      return reply.status(200).send(responseObj);
    }
  );

  // POST /users/resolve-usernames (internal batch resolution for chat-service)
  app.post<{ Body: { usernames: string[] } }>(
    '/users/resolve-usernames',
    {
      preHandler: [verifyInternalToken, internalResolveUsernamesRateLimiter],
      schema: {
        description: 'Internal batch resolve usernames to userIds (case-insensitive)',
        tags: ['Users', 'Internal'],
        body: {
          type: 'object',
          required: ['usernames'],
          additionalProperties: false,
          properties: {
            usernames: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: { type: 'string', minLength: 1, maxLength: 64 },
            },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: {
              anyOf: [{ type: 'string' }, { type: 'null' }],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const normalized = Array.from(
        new Set(
          request.body.usernames
            .map((u) => u.trim().toLowerCase())
            .filter((u) => u.length > 0)
        )
      );

      const result: Record<string, string | null> = {};
      for (const uname of normalized) {
        result[uname] = null;
      }

      if (normalized.length > 0) {
        const docs = await getProfilesCollection()
          .find(
            { username: { $in: normalized } },
            { projection: { userId: 1, username: 1 } }
          )
          .toArray();
        for (const doc of docs) {
          if (doc.username) {
            result[doc.username.toLowerCase()] = doc.userId;
          }
        }
      }

      return reply.status(200).send(result);
    }
  );

  // GET /users/:userId/chat-permission?requesterId=<viewerId> (internal for chat-service)
  app.get<{ Params: ByUserIdParams; Querystring: { requesterId?: string } }>(
    '/users/:userId/chat-permission',
    {
      preHandler: [verifyInternalToken],
      schema: {
        description: 'Internal check whether requesterId may start a new DM with userId',
        tags: ['Users', 'Internal'],
        params: {
          type: 'object',
          properties: { userId: { type: 'string', minLength: 1 } },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: { requesterId: { type: 'string', minLength: 1 } },
          required: ['requesterId'],
        },
        response: {
          200: {
            type: 'object',
            properties: {
              allowed: { type: 'boolean' },
              reason: { type: 'string', nullable: true },
            },
            required: ['allowed', 'reason'],
          },
        },
      },
    },
    async (request, reply) => {
      const targetUserId = (request.params.userId || '').trim();
      const requesterId = (request.query.requesterId || '').trim();
      const cacheKey = `chat-perm:${requesterId}:${targetUserId}`;

      try {
        const cached = await getRedisClient().get(cacheKey);
        if (cached) {
          return reply.status(200).send(JSON.parse(cached));
        }
      } catch {
        // Ignore Redis cache errors
      }

      const targetProfile = await getProfilesCollection().findOne(
        { userId: targetUserId },
        { projection: { userId: 1, isPrivate: 1 } }
      );
      if (!targetProfile) {
        throw new NotFoundError('User not found', 'user_not_found');
      }

      let payload: { allowed: boolean; reason: string | null };
      if (targetUserId === requesterId || !targetProfile.isPrivate) {
        payload = { allowed: true, reason: null };
      } else {
        const targetFollowsRequester = await getFollowsCollection().findOne({
          followerId: targetUserId,
          followingId: requesterId,
        });
        if (targetFollowsRequester) {
          payload = { allowed: true, reason: null };
        } else {
          payload = { allowed: false, reason: 'private_account_no_mutual_follow' };
        }
      }

      try {
        await getRedisClient().set(cacheKey, JSON.stringify(payload), 'EX', 300);
      } catch {
        // Ignore Redis cache errors
      }

      return reply.status(200).send(payload);
    }
  );

  // GET /users/:userId/qr (public PNG QR code for profile sharing)
  app.get<{ Params: ByUserIdParams; Querystring: { size?: string | number } }>(
    '/users/:userId/qr',
    {
      preHandler: [userQrRateLimiter],
      schema: {
        description: 'Generate or retrieve cached 24h PNG QR code linking to user profile',
        tags: ['Users'],
        params: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
          },
          required: ['userId'],
        },
        querystring: {
          type: 'object',
          properties: {
            size: { type: 'integer', enum: [256, 512], default: 256 },
          },
        },
      },
    },
    async (request, reply) => {
      const userId = (request.params.userId || '').trim();
      const rawSize = request.query?.size;
      const numericSize = rawSize === undefined || rawSize === '' ? 256 : Number(rawSize);
      if (numericSize !== 256 && numericSize !== 512) {
        throw new BadRequestError('size must be 256 or 512', 'invalid_qr_size');
      }

      const pngBuffer = await getUserQrPng(userId, numericSize as QrSize);
      return reply
        .status(200)
        .header('Content-Type', 'image/png')
        .header('Cache-Control', 'public, max-age=86400')
        .send(pngBuffer);
    }
  );

  // POST /users/me/attribution — write-once signup source / space attribution
  app.post(
    '/users/me/attribution',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Record write-once signup platform, invite code, and space attribution',
        tags: ['Users'],
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            platform: { type: 'string', maxLength: 64 },
            referrer: { type: 'string', maxLength: 160 },
            inviteCode: { type: 'string', maxLength: 64 },
            spaceId: { type: 'string', maxLength: 64 },
            spaceName: { type: 'string', maxLength: 120 },
          },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user!.userId;
      const body = (request.body || {}) as {
        platform?: string;
        referrer?: string;
        inviteCode?: string;
        spaceId?: string;
        spaceName?: string;
      };
      const col = getProfilesCollection();
      const existing = (await col.findOne({ userId })) as Record<string, unknown> | null;
      if (!existing) {
        return reply.status(200).send({ ok: false, updated: false });
      }
      const patch: Record<string, unknown> = {};
      if (body.platform?.trim() && (!existing.signupPlatform || existing.signupPlatform === 'web')) {
        patch.signupPlatform = body.platform.trim().slice(0, 64);
      }
      if (body.referrer?.trim() && !existing.signupReferrer) {
        patch.signupReferrer = body.referrer.trim().slice(0, 160);
      }
      if (body.inviteCode?.trim() && !existing.signupInviteCode) {
        patch.signupInviteCode = body.inviteCode.trim().slice(0, 64);
      }
      if (body.spaceId?.trim() && !existing.signupSpaceId) {
        patch.signupSpaceId = body.spaceId.trim().slice(0, 64);
      }
      if (body.spaceName?.trim() && !existing.signupSpaceName) {
        patch.signupSpaceName = body.spaceName.trim().slice(0, 120);
      }
      if (Object.keys(patch).length > 0) {
        if (!existing.signupAttributedAt) patch.signupAttributedAt = new Date();
        patch.updatedAt = new Date();
        await col.updateOne({ userId }, { $set: patch });
        return reply.status(200).send({ ok: true, updated: true });
      }
      return reply.status(200).send({ ok: true, updated: false });
    }
  );
};
