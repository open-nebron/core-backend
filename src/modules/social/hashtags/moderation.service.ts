import { ObjectId, type Db } from 'mongodb';
import { env } from '../../../config/env.js';
import {
  getBannedHashtagsCollection,
  getCommentsCollection,
  getHashtagFollowsCollection,
  getModerationQueueCollection,
  getPostsCollection,
  getProfilesCollection,
  getReelsCollection,
  type ModerationQueueContentType,
  type ModerationQueueStatus,
} from '../../../db/mongo.js';
import { computePublicUrl } from '../../../lib/r2.js';
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../../../utils/errors.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../../events/publisher.js';
import { getBlockedUserIds } from '../block-filter.js';
import { defaultPostService } from '../posts/service.js';

const TAG_REGEX = /^[a-z0-9_]{1,50}$/;

export function normalizeHashtag(raw: string): string {
  const cleaned = (raw || '').replace(/^#/, '').trim().toLowerCase();
  if (!TAG_REGEX.test(cleaned)) {
    throw new BadRequestError(
      'Hashtag must be 1-50 characters using only lowercase letters, numbers, and underscores',
      'invalid_tag'
    );
  }
  return cleaned;
}

export class HashtagBannedError extends AppError {
  public readonly reason?: string;
  public readonly tags?: string[];

  constructor(statusCode: number, message: string, options: { reason?: string; tags?: string[] } = {}) {
    super(statusCode, 'hashtag_banned', message);
    this.reason = options.reason;
    this.tags = options.tags;
  }
}

export class HashtagFollowAndModerationService {
  private readonly customDb?: Db;
  private readonly publisher: RedisStreamsEventPublisher;

  constructor(deps: { db?: Db; publisher?: RedisStreamsEventPublisher } = {}) {
    this.customDb = deps.db;
    this.publisher = deps.publisher ?? defaultEventPublisher;
  }

  private async safePublish(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.warn('[HashtagModeration] Failed to publish event:', err);
    }
  }

  async getBannedTagSet(): Promise<Set<string>> {
    const docs = await getBannedHashtagsCollection(this.customDb)
      .find({}, { projection: { tag: 1 } })
      .toArray();
    return new Set(docs.map((d) => d.tag));
  }

  async getBannedTagDoc(tag: string) {
    return getBannedHashtagsCollection(this.customDb).findOne({ tag });
  }

  async followHashtag(userId: string, rawTag: string): Promise<void> {
    const tag = normalizeHashtag(rawTag);
    const banned = await this.getBannedTagDoc(tag);
    if (banned) {
      throw new HashtagBannedError(400, 'Cannot follow a banned hashtag', { reason: banned.reason, tags: [tag] });
    }

    const col = getHashtagFollowsCollection(this.customDb);
    const existing = await col.findOne({ userId, tag });
    if (existing) {
      return;
    }

    const currentCount = await col.countDocuments({ userId });
    if (currentCount >= env.DECISION_HASHTAG_FOLLOW_CAP) {
      throw new AppError(
        429,
        'too_many_follows',
        `Cannot follow more than ${env.DECISION_HASHTAG_FOLLOW_CAP} hashtags`
      );
    }

    const now = new Date();
    await col.updateOne(
      { userId, tag },
      { $setOnInsert: { userId, tag, createdAt: now } },
      { upsert: true }
    );

    await this.safePublish(() =>
      this.publisher.publishHashtagFollowed({ userId, tag, at: now.toISOString() })
    );
  }

  async unfollowHashtag(userId: string, rawTag: string): Promise<void> {
    const tag = normalizeHashtag(rawTag);
    const col = getHashtagFollowsCollection(this.customDb);
    const res = await col.deleteOne({ userId, tag });
    if (res.deletedCount > 0) {
      await this.safePublish(() =>
        this.publisher.publishHashtagUnfollowed({ userId, tag, at: new Date().toISOString() })
      );
    }
  }

  async getHashtagSummary(rawTag: string, viewerId?: string) {
    const tag = normalizeHashtag(rawTag);
    const [bannedDoc, followerCount, postCount, followDoc] = await Promise.all([
      getBannedHashtagsCollection(this.customDb).findOne({ tag }),
      getHashtagFollowsCollection(this.customDb).countDocuments({ tag }),
      getPostsCollection(this.customDb).countDocuments({ hashtags: tag, deleted: false }),
      viewerId
        ? getHashtagFollowsCollection(this.customDb).findOne({ userId: viewerId, tag })
        : Promise.resolve(null),
    ]);

    if (bannedDoc) {
      return {
        tag,
        postCount: 0,
        followerCount,
        followedByViewer: Boolean(followDoc),
        banned: true,
        reason: bannedDoc.reason,
        message: 'This hashtag has been restricted by administrators',
      };
    }

    return {
      tag,
      postCount,
      followerCount,
      followedByViewer: Boolean(followDoc),
      banned: false,
    };
  }

  async getFollowedHashtags(userId: string, limit: number = 50, before?: string) {
    const col = getHashtagFollowsCollection(this.customDb);
    const filter: Record<string, any> = { userId };
    if (before) {
      const beforeDate = new Date(before);
      if (!Number.isNaN(beforeDate.getTime())) {
        filter.createdAt = { $lt: beforeDate };
      }
    }

    const docs = await col
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = hasMore ? docs.slice(0, limit) : docs;
    const tags = slice.map((d) => d.tag);

    const [bannedDocs, followerCounts] = await Promise.all([
      tags.length > 0
        ? getBannedHashtagsCollection(this.customDb).find({ tag: { $in: tags } }).toArray()
        : Promise.resolve([]),
      tags.length > 0
        ? col
            .aggregate<{ _id: string; count: number }>([
              { $match: { tag: { $in: tags } } },
              { $group: { _id: '$tag', count: { $sum: 1 } } },
            ])
            .toArray()
        : Promise.resolve([]),
    ]);

    const bannedSet = new Set(bannedDocs.map((b) => b.tag));
    const countMap = new Map(followerCounts.map((c) => [c._id, c.count]));

    return {
      data: slice.map((d) => ({
        tag: d.tag,
        followerCount: countMap.get(d.tag) ?? 0,
        followedAt: d.createdAt.toISOString(),
        banned: bannedSet.has(d.tag),
      })),
      hasMore,
    };
  }

  async getFollowedHashtagsFeed(viewerId: string, limit: number = 20, before?: string) {
    const [follows, bannedSet, blockedIds] = await Promise.all([
      getHashtagFollowsCollection(this.customDb).find({ userId: viewerId }).toArray(),
      this.getBannedTagSet(),
      getBlockedUserIds(viewerId, undefined, this.customDb),
    ]);

    const activeTags = follows.map((f) => f.tag).filter((t) => !bannedSet.has(t));
    if (activeTags.length === 0) {
      return { data: [], hasMore: false };
    }

    const excludedAuthors = [viewerId, ...Array.from(blockedIds)];
    const filter: Record<string, any> = {
      deleted: false,
      hashtags: { $in: activeTags },
      authorId: { $nin: excludedAuthors },
    };
    if (bannedSet.size > 0) {
      filter.hashtags = { $in: activeTags, $nin: Array.from(bannedSet) };
    }
    if (before) {
      const beforeDate = new Date(before);
      if (!Number.isNaN(beforeDate.getTime())) {
        filter.createdAt = { $lt: beforeDate };
      }
    }

    const rawPosts = await getPostsCollection(this.customDb)
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = rawPosts.length > limit;
    const slice = hasMore ? rawPosts.slice(0, limit) : rawPosts;
    const data = await defaultPostService.formatPostsList(viewerId, slice, { excludeBanned: true });
    return { data, hasMore };
  }

  async findBannedTagsInList(hashtags: string[]): Promise<string[]> {
    if (!hashtags || hashtags.length === 0) return [];
    const normalized = Array.from(new Set(hashtags.map((h) => h.replace(/^#/, '').trim().toLowerCase()).filter(Boolean)));
    if (normalized.length === 0) return [];
    const banned = await getBannedHashtagsCollection(this.customDb)
      .find({ tag: { $in: normalized } })
      .toArray();
    return banned.map((b) => b.tag);
  }

  async assertDropModeAllowed(hashtags: string[]): Promise<string[]> {
    const violations = await this.findBannedTagsInList(hashtags);
    if (violations.length > 0 && env.DECISION_BANNED_TAG_HANDLING === 'drop') {
      throw new HashtagBannedError(400, `Content contains banned hashtag(s): ${violations.join(', ')}`, {
        tags: violations,
      });
    }
    return violations;
  }

  async enqueueBannedTagContent(input: {
    type: ModerationQueueContentType;
    contentId: string;
    authorId: string;
    hashtags: string[];
    contentPreview: string;
  }): Promise<void> {
    const violations = await this.findBannedTagsInList(input.hashtags);
    if (violations.length === 0) return;

    const queueCol = getModerationQueueCollection(this.customDb);
    const now = new Date();
    const preview = (input.contentPreview || '').slice(0, 200);

    for (const tag of violations) {
      const res = await queueCol.insertOne({
        type: input.type,
        contentId: input.contentId,
        authorId: input.authorId,
        reason: 'banned_hashtag',
        metadata: { tag, contentPreview: preview },
        status: 'pending',
        reviewedBy: null,
        reviewedAt: null,
        createdAt: now,
      });
      await this.safePublish(() =>
        this.publisher.publishModerationQueued({
          queueId: res.insertedId.toString(),
          type: input.type,
          contentId: input.contentId,
          authorId: input.authorId,
          reason: 'banned_hashtag',
          at: now.toISOString(),
        })
      );
    }
  }

  async banHashtag(rawTag: string, adminId: string, reason: string): Promise<void> {
    const tag = normalizeHashtag(rawTag);
    const bannedCol = getBannedHashtagsCollection(this.customDb);
    const existing = await bannedCol.findOne({ tag });
    if (existing) {
      return;
    }

    const now = new Date();
    await bannedCol.insertOne({
      tag,
      bannedBy: adminId,
      reason,
      bannedAt: now,
    });

    await this.safePublish(() =>
      this.publisher.publishHashtagBanned({
        tag,
        bannedBy: adminId,
        reason,
        at: now.toISOString(),
      })
    );

    // Queue existing posts & reels using this tag for admin review
    const [posts, reels] = await Promise.all([
      getPostsCollection(this.customDb)
        .find({ hashtags: tag, deleted: false })
        .toArray(),
      getReelsCollection(this.customDb)
        .find({ caption: new RegExp(`#${tag}\\b`, 'i'), deleted: false })
        .toArray(),
    ]);

    const queueDocs: any[] = [];
    for (const p of posts) {
      queueDocs.push({
        type: 'post',
        contentId: p._id.toString(),
        authorId: p.authorId,
        reason: 'banned_hashtag',
        metadata: { tag, contentPreview: (p.body || '').slice(0, 200) },
        status: 'pending',
        reviewedBy: null,
        reviewedAt: null,
        createdAt: now,
      });
    }
    for (const r of reels) {
      queueDocs.push({
        type: 'reel',
        contentId: r._id.toString(),
        authorId: r.authorId,
        reason: 'banned_hashtag',
        metadata: { tag, contentPreview: (r.caption || '').slice(0, 200) },
        status: 'pending',
        reviewedBy: null,
        reviewedAt: null,
        createdAt: now,
      });
    }

    if (queueDocs.length > 0) {
      await getModerationQueueCollection(this.customDb).insertMany(queueDocs);
    }
  }

  async unbanHashtag(rawTag: string, adminId: string): Promise<void> {
    const tag = normalizeHashtag(rawTag);
    const res = await getBannedHashtagsCollection(this.customDb).deleteOne({ tag });
    if (res.deletedCount > 0) {
      await this.safePublish(() =>
        this.publisher.publishHashtagUnbanned({
          tag,
          unbannedBy: adminId,
          at: new Date().toISOString(),
        })
      );
    }
  }

  async listBannedHashtags(limit: number = 30, before?: string) {
    const bannedCol = getBannedHashtagsCollection(this.customDb);
    const filter: Record<string, any> = {};
    if (before) {
      const d = new Date(before);
      if (!Number.isNaN(d.getTime())) {
        filter.bannedAt = { $lt: d };
      }
    }

    const docs = await bannedCol
      .find(filter)
      .sort({ bannedAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = hasMore ? docs.slice(0, limit) : docs;

    const postsCol = getPostsCollection(this.customDb);
    const commentsCol = getCommentsCollection(this.customDb);

    const data = await Promise.all(
      slice.map(async (b) => {
        const [pCount, cCount] = await Promise.all([
          postsCol.countDocuments({ hashtags: b.tag, deleted: false }),
          commentsCol.countDocuments({ body: new RegExp(`#${b.tag}\\b`, 'i'), deleted: false }),
        ]);
        return {
          tag: b.tag,
          reason: b.reason,
          bannedBy: b.bannedBy,
          bannedAt: b.bannedAt.toISOString(),
          affectedContentCount: pCount + cCount,
        };
      })
    );

    return { data, hasMore };
  }

  async listModerationQueue(query: {
    status?: ModerationQueueStatus | 'all';
    limit?: number;
    before?: string;
    type?: ModerationQueueContentType;
  }) {
    const queueCol = getModerationQueueCollection(this.customDb);
    const limit = query.limit ?? 30;
    const filter: Record<string, any> = {};
    if (!query.status || query.status !== 'all') {
      filter.status = query.status ?? 'pending';
    }
    if (query.type) {
      filter.type = query.type;
    }
    if (query.before) {
      const d = new Date(beforeOrUndefined(query.before) ?? '');
      if (!Number.isNaN(d.getTime())) {
        filter.createdAt = { $lt: d };
      }
    }

    const docs = await queueCol
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = hasMore ? docs.slice(0, limit) : docs;
    const authorIds = Array.from(new Set(slice.map((d) => d.authorId)));
    const profiles =
      authorIds.length > 0
        ? await getProfilesCollection(this.customDb).find({ userId: { $in: authorIds } }).toArray()
        : [];
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    const data = slice.map((d) => {
      const p = profileMap.get(d.authorId);
      return {
        id: d._id.toString(),
        type: d.type,
        contentId: d.contentId,
        authorId: d.authorId,
        reason: d.reason,
        metadata: d.metadata,
        status: d.status,
        reviewedBy: d.reviewedBy ?? null,
        reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
        createdAt: d.createdAt.toISOString(),
        author: p
          ? {
              userId: p.userId,
              username: p.username,
              name: p.name ?? null,
              avatarUrl: computePublicUrl(p.avatarKey, p.updatedAt),
              verified: Boolean(p.verified),
            }
          : null,
      };
    });

    return { data, hasMore };
  }

  async approveQueueEntry(id: string, adminId: string): Promise<void> {
    if (!ObjectId.isValid(id)) {
      throw new BadRequestError('Invalid moderation queue ID', 'invalid_id');
    }
    const queueCol = getModerationQueueCollection(this.customDb);
    const entry = await queueCol.findOne({ _id: new ObjectId(id) });
    if (!entry) {
      throw new NotFoundError('Moderation queue entry not found', 'not_found');
    }
    if (entry.status !== 'pending') {
      throw new ConflictError('Moderation queue entry is already reviewed', 'not_pending');
    }

    await queueCol.updateOne(
      { _id: entry._id },
      { $set: { status: 'approved', reviewedBy: adminId, reviewedAt: new Date() } }
    );
  }

  async removeQueueEntry(id: string, adminId: string): Promise<void> {
    if (!ObjectId.isValid(id)) {
      throw new BadRequestError('Invalid moderation queue ID', 'invalid_id');
    }
    const queueCol = getModerationQueueCollection(this.customDb);
    const entry = await queueCol.findOne({ _id: new ObjectId(id) });
    if (!entry) {
      throw new NotFoundError('Moderation queue entry not found', 'not_found');
    }
    if (entry.status !== 'pending') {
      throw new ConflictError('Moderation queue entry is already reviewed', 'not_pending');
    }

    const now = new Date();
    if (ObjectId.isValid(entry.contentId)) {
      const contentOid = new ObjectId(entry.contentId);
      if (entry.type === 'post') {
        await getPostsCollection(this.customDb).updateOne(
          { _id: contentOid },
          { $set: { deleted: true, updatedAt: now } }
        );
      } else if (entry.type === 'comment') {
        await getCommentsCollection(this.customDb).updateOne(
          { _id: contentOid },
          { $set: { deleted: true, body: '[deleted]', updatedAt: now } }
        );
      } else if (entry.type === 'reel') {
        await getReelsCollection(this.customDb).updateOne(
          { _id: contentOid },
          { $set: { deleted: true, updatedAt: now } }
        );
      }
    }

    await queueCol.updateOne(
      { _id: entry._id },
      { $set: { status: 'removed', reviewedBy: adminId, reviewedAt: now } }
    );
  }
}

function beforeOrUndefined(raw?: string): string | undefined {
  return raw && raw.trim() ? raw.trim() : undefined;
}

export const defaultHashtagModerationService = new HashtagFollowAndModerationService();
