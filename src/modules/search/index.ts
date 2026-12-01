import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { authenticateRequest } from '../../auth/hook.js';
import { getFollowsCollection, getPostsCollection, getProfilesCollection, getReelsCollection } from '../../db/mongo.js';
import { getBlockedUserIds } from '../social/block-filter.js';
import { isViewerAdmin } from '../privacy/visibility.js';
import { defaultHashtagModerationService } from '../social/hashtags/moderation.service.js';
import { defaultPostService } from '../social/posts/service.js';
import { defaultReelsService } from '../reels/reels.service.js';
import { defaultSocialSearchService } from './meili.service.js';

const socialSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(100),
  type: z.enum(['posts', 'reels']).default('posts'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const searchRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get(
    '/search/social',
    {
      preHandler: [authenticateRequest],
      schema: {
        description: 'Search public posts and reels via Meilisearch with block filtering',
        tags: ['Search'],
        querystring: {
          type: 'object',
          required: ['q'],
          properties: {
            q: { type: 'string', minLength: 1, maxLength: 100 },
            type: { type: 'string', enum: ['posts', 'reels'], default: 'posts' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const viewerId = request.user.userId;
      const { q, type, limit } = socialSearchQuerySchema.parse(request.query);

      const [blockedIds, bannedProfiles, privateProfiles, viewerFollows, isAdmin, bannedTags] = await Promise.all([
        getBlockedUserIds(viewerId),
        getProfilesCollection()
          .find({ isBanned: true }, { projection: { userId: 1 } })
          .toArray(),
        getProfilesCollection()
          .find({ isPrivate: true }, { projection: { userId: 1 } })
          .toArray(),
        getFollowsCollection()
          .find({ followerId: viewerId }, { projection: { followingId: 1 } })
          .toArray(),
        isViewerAdmin(viewerId),
        defaultHashtagModerationService.getBannedTagSet(),
      ]);

      const excludeAuthorIds = new Set<string>(blockedIds);
      for (const b of bannedProfiles) {
        excludeAuthorIds.add(b.userId);
      }
      if (!isAdmin) {
        const followingSet = new Set(viewerFollows.map((f) => f.followingId));
        for (const p of privateProfiles) {
          if (p.userId !== viewerId && !followingSet.has(p.userId)) {
            excludeAuthorIds.add(p.userId);
          }
        }
      }

      if (type === 'posts') {
        const ids = await defaultSocialSearchService.searchPostIds(q, excludeAuthorIds, limit);
        if (ids.length === 0) {
          return reply.status(200).send({ query: q, type, items: [] });
        }

        const oids = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
        const rawDocs = await getPostsCollection()
          .find({ _id: { $in: oids }, deleted: false })
          .toArray();
        const docMap = new Map(rawDocs.map((d) => [d._id.toString(), d]));
        const orderedDocs = ids
          .map((id) => docMap.get(id))
          .filter((d): d is NonNullable<typeof d> => {
            if (!d) return false;
            if (bannedTags.size > 0 && Array.isArray(d.hashtags)) {
              return !d.hashtags.some((t) => bannedTags.has(t.toLowerCase()));
            }
            return true;
          });

        const items = await defaultPostService.formatPostsList(viewerId, orderedDocs, {
          excludeBanned: true,
        });
        return reply.status(200).send({ query: q, type, items });
      }

      const ids = await defaultSocialSearchService.searchReelIds(q, excludeAuthorIds, limit);
      if (ids.length === 0) {
        return reply.status(200).send({ query: q, type, items: [] });
      }

      const oids = ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
      const rawReels = await getReelsCollection()
        .find({ _id: { $in: oids }, deleted: false })
        .toArray();
      const reelMap = new Map(rawReels.map((r) => [r._id.toString(), r]));
      const orderedReels = ids
        .map((id) => reelMap.get(id))
        .filter((r): r is NonNullable<typeof r> => {
          if (!r) return false;
          if (bannedTags.size > 0 && r.caption) {
            const matches = r.caption.match(/#([a-z0-9_]{1,50})/gi) ?? [];
            return !matches.some((m) => bannedTags.has(m.slice(1).toLowerCase()));
          }
          return true;
        });

      const items = await defaultReelsService.enrichReels(orderedReels, viewerId);
      return reply.status(200).send({ query: q, type, items });
    }
  );
};
