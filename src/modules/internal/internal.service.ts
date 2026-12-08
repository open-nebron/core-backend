import { ObjectId, type Db } from 'mongodb';
import {
  getCommentsCollection,
  getContentViewsCollection,
  getDb,
  getFollowsCollection,
  getImpressionsCollection,
  getPostLikesCollection,
  getPostsCollection,
  getProfilesCollection,
  getReelLikesCollection,
  getReelsCollection,
  getReportsCollection,
  getSavedPostsCollection,
  getSavedReelsCollection,
  getUserKeysCollection,
  type PostDocument,
  type ProfileDocument,
  type ReelDocument,
} from '../../db/mongo.js';
import { resolveMediaUrl } from '../../lib/r2.js';
import { RelationshipRepository } from '../relationships/repository.js';
import { computeEngagementVelocity } from '../explore/explore.service.js';

export interface InternalAuthorInfo {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isPrivate: boolean;
}

export interface InternalPostItem {
  postId: string;
  id: string;
  authorId: string;
  body: string;
  imageUrl: string | null;
  blurhash: string | null;
  mentions: string[];
  hashtags: string[];
  likeCount: number;
  commentCount: number;
  saveCount: number;
  shareCount: number;
  activeReportCount?: number;
  uniqueCommenterCount?: number;
  sensitive?: boolean;
  likedByViewer: boolean;
  savedByViewer: boolean;
  createdAt: string;
  isPrivate: boolean;
  author: InternalAuthorInfo;
}

export interface InternalReelItem {
  reelId: string;
  id: string;
  authorId: string;
  caption: string | null;
  videoUrl: string;
  thumbnailUrl: string | null;
  blurhash: string | null;
  duration: number;
  hashtags: string[];
  likeCount: number;
  commentCount: number;
  saveCount: number;
  shareCount: number;
  viewCount: number;
  activeReportCount?: number;
  uniqueCommenterCount?: number;
  sensitive?: boolean;
  likedByMe: boolean;
  savedByViewer: boolean;
  createdAt: string;
  isPrivate: boolean;
  author: InternalAuthorInfo;
}

export interface InternalUserSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isPrivate: boolean;
  followerCount: number;
}

function extractHashtags(text: string | null | undefined, existing?: string[]): string[] {
  const set = new Set<string>((existing ?? []).map((t) => t.toLowerCase()));
  if (typeof text === 'string' && text.length > 0) {
    const matches = text.match(/#[a-zA-Z0-9_]{1,50}/g);
    if (matches) {
      for (const m of matches) {
        set.add(m.slice(1).toLowerCase());
      }
    }
  }
  return Array.from(set);
}

export class InternalService {
  private customDb?: Db;

  constructor(customDb?: Db) {
    this.customDb = customDb;
  }

  private db(): Db {
    return this.customDb ?? getDb();
  }

  async getFollowingIds(userId: string, limit: number = 1000): Promise<string[]> {
    const docs = await getFollowsCollection(this.db())
      .find({ followerId: userId }, { projection: { followingId: 1 } })
      .limit(limit)
      .toArray();
    return docs.map((d) => d.followingId);
  }

  async getFollowerIds(userId: string, limit: number = 2000): Promise<string[]> {
    const docs = await getFollowsCollection(this.db())
      .find({ followingId: userId }, { projection: { followerId: 1 } })
      .limit(limit)
      .toArray();
    return docs.map((d) => d.followerId);
  }

  async getBlockedIds(userId: string, limit: number = 500): Promise<string[]> {
    const repo = new RelationshipRepository(this.db());
    const col = (repo as any).getCollection();
    const docs = await col
      .find({
        $or: [
          { fromUserId: userId, blocked: true },
          { toUserId: userId, blocked: true },
        ],
      })
      .limit(limit * 2)
      .toArray();

    const blockedSet = new Set<string>();
    for (const doc of docs) {
      if (doc.fromUserId === userId && doc.toUserId) {
        blockedSet.add(doc.toUserId);
      }
      if (doc.toUserId === userId && doc.fromUserId) {
        blockedSet.add(doc.fromUserId);
      }
    }
    return Array.from(blockedSet).slice(0, limit);
  }

  async getUsersBatch(userIds: string[]): Promise<InternalUserSummary[]> {
    if (userIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(userIds));
    const profiles = await getProfilesCollection(this.db())
      .find({ userId: { $in: uniqueIds }, isBanned: { $ne: true } })
      .toArray();

    return profiles.map((p) => ({
      userId: p.userId,
      username: p.username,
      name: p.name ?? null,
      avatarUrl: resolveMediaUrl(p.avatarKey, null),
      verified: Boolean(p.verified),
      isPrivate: Boolean(p.isPrivate),
      followerCount: p.followerCount ?? 0,
    }));
  }

  private async buildAuthorMap(
    authorIds: string[]
  ): Promise<Map<string, InternalAuthorInfo & { isBanned: boolean }>> {
    const map = new Map<string, InternalAuthorInfo & { isBanned: boolean }>();
    if (authorIds.length === 0) return map;

    const profiles: ProfileDocument[] = await getProfilesCollection(this.db())
      .find({ userId: { $in: Array.from(new Set(authorIds)) } })
      .toArray();

    for (const p of profiles) {
      map.set(p.userId, {
        userId: p.userId,
        username: p.username,
        name: p.name ?? null,
        avatarUrl: resolveMediaUrl(p.avatarKey, null),
        verified: Boolean(p.verified),
        isPrivate: Boolean(p.isPrivate),
        isBanned: Boolean(p.isBanned),
      });
    }
    return map;
  }

  private async formatInternalPosts(
    docs: PostDocument[],
    viewerId?: string
  ): Promise<InternalPostItem[]> {
    if (docs.length === 0) return [];
    const database = this.db();
    const authorIds = docs.map((d) => d.authorId);
    const authorMap = await this.buildAuthorMap(authorIds);

    const postObjectIds = docs
      .map((d) => d._id)
      .filter((id): id is ObjectId => id instanceof ObjectId);
    const postIdStrings = docs.map((d) => d._id.toString());

    const likedSet = new Set<string>();
    const savedSet = new Set<string>();
    const activeReportsMap = new Map<string, number>();
    const uniqueCommentersMap = new Map<string, number>();

    const viewerQueries: Promise<unknown>[] = [
      getReportsCollection(database)
        .aggregate<{ _id: string; count: number }>([
          { $match: { targetType: 'post', targetId: { $in: postIdStrings }, status: 'pending' } },
          { $group: { _id: '$targetId', count: { $sum: 1 } } },
        ])
        .toArray()
        .then((rows) => {
          for (const r of rows) activeReportsMap.set(r._id, r.count);
        })
        .catch(() => {}),
      postObjectIds.length > 0
        ? getCommentsCollection(database)
            .aggregate<{ _id: ObjectId; count: number }>([
              { $match: { postId: { $in: postObjectIds }, deletedAt: null } },
              { $group: { _id: '$postId', authors: { $addToSet: '$authorId' } } },
              { $project: { count: { $size: '$authors' } } },
            ])
            .toArray()
            .then((rows) => {
              for (const r of rows) uniqueCommentersMap.set(r._id.toString(), r.count);
            })
            .catch(() => {})
        : Promise.resolve(),
    ];

    if (viewerId && postObjectIds.length > 0) {
      viewerQueries.push(
        getPostLikesCollection(database)
          .find({ userId: viewerId, postId: { $in: postObjectIds } })
          .toArray()
          .then((likes) => {
            for (const l of likes) likedSet.add(l.postId.toString());
          }),
        getSavedPostsCollection(database)
          .find({ userId: viewerId, postId: { $in: postObjectIds } })
          .toArray()
          .then((saves) => {
            for (const s of saves) savedSet.add(s.postId.toString());
          })
      );
    }

    await Promise.all(viewerQueries);

    const result: InternalPostItem[] = [];
    for (const doc of docs) {
      const author = authorMap.get(doc.authorId);
      if (author?.isBanned) continue;
      const postId = doc._id.toString();
      result.push({
        postId,
        id: postId,
        authorId: doc.authorId,
        body: doc.body,
        imageUrl: resolveMediaUrl(doc.imageKey, doc.imageUrl),
        blurhash: doc.blurhash ?? null,
        mentions: doc.mentions ?? [],
        hashtags: doc.hashtags ?? [],
        likeCount: doc.likeCount ?? 0,
        commentCount: doc.commentCount ?? 0,
        saveCount: doc.saveCount ?? 0,
        shareCount: doc.shareCount ?? 0,
        activeReportCount: activeReportsMap.get(postId) ?? 0,
        uniqueCommenterCount: uniqueCommentersMap.get(postId) ?? 0,
        sensitive: Boolean((doc as unknown as { sensitive?: boolean }).sensitive),
        likedByViewer: likedSet.has(postId),
        savedByViewer: savedSet.has(postId),
        createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
        isPrivate: Boolean(author?.isPrivate),
        author: {
          userId: doc.authorId,
          username: author?.username ?? 'unknown',
          name: author?.name ?? null,
          avatarUrl: author?.avatarUrl ?? null,
          verified: author?.verified ?? false,
          isPrivate: Boolean(author?.isPrivate),
        },
      });
    }
    return result;
  }

  private async formatInternalReels(
    docs: ReelDocument[],
    viewerId?: string
  ): Promise<InternalReelItem[]> {
    if (docs.length === 0) return [];
    const database = this.db();
    const authorIds = docs.map((d) => d.authorId);
    const authorMap = await this.buildAuthorMap(authorIds);

    const reelObjectIds = docs
      .map((d) => d._id)
      .filter((id): id is ObjectId => id instanceof ObjectId);
    const reelIdStrings = docs.map((d) => d._id.toString());

    const likedSet = new Set<string>();
    const savedSet = new Set<string>();
    const activeReportsMap = new Map<string, number>();
    const uniqueCommentersMap = new Map<string, number>();

    const reelQueries: Promise<unknown>[] = [
      getReportsCollection(database)
        .aggregate<{ _id: string; count: number }>([
          { $match: { targetId: { $in: reelIdStrings }, status: 'pending' } },
          { $group: { _id: '$targetId', count: { $sum: 1 } } },
        ])
        .toArray()
        .then((rows) => {
          for (const r of rows) activeReportsMap.set(r._id, r.count);
        })
        .catch(() => {}),
      reelObjectIds.length > 0
        ? getCommentsCollection(database)
            .aggregate<{ _id: ObjectId; count: number }>([
              { $match: { reelId: { $in: reelObjectIds }, deletedAt: null } },
              { $group: { _id: '$reelId', authors: { $addToSet: '$authorId' } } },
              { $project: { count: { $size: '$authors' } } },
            ])
            .toArray()
            .then((rows) => {
              for (const r of rows) uniqueCommentersMap.set(r._id.toString(), r.count);
            })
            .catch(() => {})
        : Promise.resolve(),
    ];

    if (viewerId && reelObjectIds.length > 0) {
      reelQueries.push(
        getReelLikesCollection(database)
          .find({ userId: viewerId, reelId: { $in: reelObjectIds } })
          .toArray()
          .then((likes) => {
            for (const l of likes) likedSet.add(l.reelId.toString());
          }),
        getSavedReelsCollection(database)
          .find({ userId: viewerId, reelId: { $in: reelObjectIds } })
          .toArray()
          .then((saves) => {
            for (const s of saves) savedSet.add(s.reelId.toString());
          })
      );
    }

    await Promise.all(reelQueries);

    const result: InternalReelItem[] = [];
    for (const doc of docs) {
      const author = authorMap.get(doc.authorId);
      if (author?.isBanned) continue;
      const reelId = doc._id.toString();
      result.push({
        reelId,
        id: reelId,
        authorId: doc.authorId,
        caption: doc.caption ?? null,
        videoUrl: resolveMediaUrl(doc.videoKey, doc.videoUrl) ?? '',
        thumbnailUrl: resolveMediaUrl(doc.thumbnailKey, doc.thumbnailUrl),
        blurhash: doc.blurhash ?? null,
        duration: doc.duration ?? 0,
        hashtags: extractHashtags(doc.caption),
        likeCount: doc.likeCount ?? 0,
        commentCount: doc.commentCount ?? 0,
        saveCount: doc.saveCount ?? 0,
        shareCount: doc.shareCount ?? 0,
        viewCount: doc.viewCount ?? 0,
        activeReportCount: activeReportsMap.get(reelId) ?? 0,
        uniqueCommenterCount: uniqueCommentersMap.get(reelId) ?? 0,
        sensitive: Boolean((doc as unknown as { sensitive?: boolean }).sensitive),
        likedByMe: likedSet.has(reelId),
        savedByViewer: savedSet.has(reelId),
        createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
        isPrivate: Boolean(author?.isPrivate),
        author: {
          userId: doc.authorId,
          username: author?.username ?? 'unknown',
          name: author?.name ?? null,
          avatarUrl: author?.avatarUrl ?? null,
          verified: author?.verified ?? false,
          isPrivate: Boolean(author?.isPrivate),
        },
      });
    }
    return result;
  }

  async getContentBatch(
    postIds: string[],
    reelIds: string[],
    viewerId?: string
  ): Promise<{ posts: InternalPostItem[]; reels: InternalReelItem[] }> {
    const database = this.db();
    const validPostIds = postIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const validReelIds = reelIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));

    const [postDocs, reelDocs] = await Promise.all([
      validPostIds.length > 0
        ? getPostsCollection(database)
            .find({ _id: { $in: validPostIds }, deleted: { $ne: true } })
            .toArray()
        : Promise.resolve([]),
      validReelIds.length > 0
        ? getReelsCollection(database)
            .find({ _id: { $in: validReelIds }, deleted: { $ne: true } })
            .toArray()
        : Promise.resolve([]),
    ]);

    const [posts, reels] = await Promise.all([
      this.formatInternalPosts(postDocs, viewerId),
      this.formatInternalReels(reelDocs, viewerId),
    ]);

    return { posts, reels };
  }

  async getViewableContentAuthors(userId: string): Promise<string[]> {
    const followingIds = await this.getFollowingIds(userId, 5000);
    return Array.from(new Set([userId, ...followingIds]));
  }

  async getTrending(
    limit: number = 50,
    excludeAuthorIds: string[] = [],
    viewerId?: string
  ): Promise<{ posts: InternalPostItem[]; reels: InternalReelItem[] }> {
    const database = this.db();
    const nowMs = Date.now();
    const since = new Date(nowMs - 7 * 24 * 3_600_000);

    const hiddenProfiles = await getProfilesCollection(database)
      .find({ $or: [{ isBanned: true }, { isPrivate: true }] }, { projection: { userId: 1 } })
      .toArray();

    const excludeSet = new Set<string>(excludeAuthorIds);
    for (const p of hiddenProfiles) {
      excludeSet.add(p.userId);
    }
    const excludeArray = Array.from(excludeSet);

    let [postCandidates, reelCandidates] = await Promise.all([
      getPostsCollection(database)
        .find({
          deleted: { $ne: true },
          authorId: { $nin: excludeArray },
          createdAt: { $gte: since },
        })
        .sort({ createdAt: -1 })
        .limit(Math.max(200, limit * 4))
        .toArray(),
      getReelsCollection(database)
        .find({
          deleted: { $ne: true },
          authorId: { $nin: excludeArray },
          createdAt: { $gte: since },
        })
        .sort({ createdAt: -1 })
        .limit(Math.max(200, limit * 4))
        .toArray(),
    ]);

    if (postCandidates.length === 0) {
      postCandidates = await getPostsCollection(database)
        .find({ deleted: { $ne: true }, authorId: { $nin: excludeArray } })
        .sort({ likeCount: -1, createdAt: -1 })
        .limit(limit)
        .toArray();
    }

    if (reelCandidates.length === 0) {
      reelCandidates = await getReelsCollection(database)
        .find({ deleted: { $ne: true }, authorId: { $nin: excludeArray } })
        .sort({ likeCount: -1, viewCount: -1, createdAt: -1 })
        .limit(limit)
        .toArray();
    }

    const sortedPosts = postCandidates
      .map((p) => {
        const { engagement, velocity } = computeEngagementVelocity(
          {
            likes: p.likeCount ?? 0,
            comments: p.commentCount ?? 0,
            shares: p.shareCount ?? 0,
            saves: p.saveCount ?? 0,
            createdAt: p.createdAt,
          },
          nowMs
        );
        return { doc: p, engagement, velocity };
      })
      .sort((a, b) => {
        if ((b.engagement > 0) !== (a.engagement > 0)) {
          return b.engagement > 0 ? 1 : -1;
        }
        if (b.velocity !== a.velocity) return b.velocity - a.velocity;
        return new Date(b.doc.createdAt).getTime() - new Date(a.doc.createdAt).getTime();
      })
      .slice(0, limit)
      .map((s) => s.doc);

    const sortedReels = reelCandidates
      .map((r) => {
        const { engagement, velocity } = computeEngagementVelocity(
          {
            likes: r.likeCount ?? 0,
            comments: r.commentCount ?? 0,
            shares: r.shareCount ?? 0,
            saves: r.saveCount ?? 0,
            createdAt: r.createdAt,
          },
          nowMs
        );
        return { doc: r, engagement, velocity };
      })
      .sort((a, b) => {
        if ((b.engagement > 0) !== (a.engagement > 0)) {
          return b.engagement > 0 ? 1 : -1;
        }
        if (b.velocity !== a.velocity) return b.velocity - a.velocity;
        return (b.doc.viewCount ?? 0) - (a.doc.viewCount ?? 0);
      })
      .slice(0, limit)
      .map((s) => s.doc);

    const [posts, reels] = await Promise.all([
      this.formatInternalPosts(sortedPosts, viewerId),
      this.formatInternalReels(sortedReels, viewerId),
    ]);

    return { posts, reels };
  }

  async getRecentImpressions(
    userId: string,
    sinceDays: number = 7
  ): Promise<{ postIds: string[]; reelIds: string[] }> {
    const database = this.db();
    const since = new Date(Date.now() - sinceDays * 24 * 3_600_000);

    const [impressionDocs, viewDocs] = await Promise.all([
      getImpressionsCollection(database)
        .find(
          { userId, seenAt: { $gte: since }, contentType: { $in: ['post', 'reel'] } },
          { projection: { contentType: 1, contentId: 1 } }
        )
        .limit(2000)
        .toArray(),
      getContentViewsCollection(database)
        .find(
          { userId, startedAt: { $gte: since }, contentType: { $in: ['post', 'reel'] } },
          { projection: { contentType: 1, contentId: 1 } }
        )
        .limit(2000)
        .toArray(),
    ]);

    const postSet = new Set<string>();
    const reelSet = new Set<string>();

    for (const d of impressionDocs) {
      if (d.contentType === 'post') postSet.add(d.contentId);
      else if (d.contentType === 'reel') reelSet.add(d.contentId);
    }
    for (const v of viewDocs) {
      if (v.contentType === 'post') postSet.add(v.contentId);
      else if (v.contentType === 'reel') reelSet.add(v.contentId);
    }

    return {
      postIds: Array.from(postSet),
      reelIds: Array.from(reelSet),
    };
  }

  async getContentByAuthors(
    authorIds: string[],
    sinceDays: number = 14,
    limit: number = 100,
    viewerId?: string
  ): Promise<{ posts: InternalPostItem[]; reels: InternalReelItem[] }> {
    if (authorIds.length === 0) return { posts: [], reels: [] };
    const database = this.db();
    const since = new Date(Date.now() - sinceDays * 24 * 3_600_000);

    const [postDocs, reelDocs] = await Promise.all([
      getPostsCollection(database)
        .find({
          authorId: { $in: authorIds },
          deleted: { $ne: true },
          createdAt: { $gte: since },
        })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray(),
      getReelsCollection(database)
        .find({
          authorId: { $in: authorIds },
          deleted: { $ne: true },
          createdAt: { $gte: since },
        })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray(),
    ]);

    const [posts, reels] = await Promise.all([
      this.formatInternalPosts(postDocs, viewerId),
      this.formatInternalReels(reelDocs, viewerId),
    ]);

    return { posts, reels };
  }

  async getPublicDiscoveryContent(
    excludeAuthorIds: string[],
    limit: number = 50,
    viewerId?: string
  ): Promise<{ posts: InternalPostItem[]; reels: InternalReelItem[] }> {
    const database = this.db();
    const hiddenProfiles = await getProfilesCollection(database)
      .find({ $or: [{ isBanned: true }, { isPrivate: true }] }, { projection: { userId: 1 } })
      .toArray();

    const excludeSet = new Set<string>(excludeAuthorIds);
    for (const p of hiddenProfiles) excludeSet.add(p.userId);
    const excludeArray = Array.from(excludeSet);

    const postLimit = Math.ceil(limit * 0.7);
    const reelLimit = Math.max(1, limit - postLimit);

    const [postDocs, reelDocs] = await Promise.all([
      getPostsCollection(database)
        .aggregate<PostDocument>([
          { $match: { deleted: { $ne: true }, authorId: { $nin: excludeArray } } },
          { $sample: { size: postLimit } },
        ])
        .toArray(),
      getReelsCollection(database)
        .aggregate<ReelDocument>([
          { $match: { deleted: { $ne: true }, authorId: { $nin: excludeArray } } },
          { $sample: { size: reelLimit } },
        ])
        .toArray(),
    ]);

    const [posts, reels] = await Promise.all([
      this.formatInternalPosts(postDocs, viewerId),
      this.formatInternalReels(reelDocs, viewerId),
    ]);

    return { posts, reels };
  }

  async getRecentlyGainedFollowers(
    sinceDays: number = 7,
    excludeUserIds: string[] = [],
    limit: number = 50
  ): Promise<{ users: Array<InternalUserSummary & { gainedFollowers: number }> }> {
    const database = this.db();
    const since = new Date(Date.now() - sinceDays * 24 * 3_600_000);
    const excludeSet = new Set<string>(excludeUserIds);

    const agg = await getFollowsCollection(database)
      .aggregate<{ _id: string; count: number }>([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: '$followingId', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: limit * 2 },
      ])
      .toArray();

    const gainedMap = new Map<string, number>();
    const candidateIds: string[] = [];
    for (const row of agg) {
      if (!excludeSet.has(row._id)) {
        gainedMap.set(row._id, row.count);
        candidateIds.push(row._id);
      }
    }

    const profiles =
      candidateIds.length > 0
        ? await getProfilesCollection(database)
            .find({
              userId: { $in: candidateIds },
              isBanned: { $ne: true },
              isPrivate: { $ne: true },
            })
            .toArray()
        : [];

    const byId = new Map(profiles.map((p) => [p.userId, p]));
    const users: Array<InternalUserSummary & { gainedFollowers: number }> = [];

    for (const uid of candidateIds) {
      const p = byId.get(uid);
      if (!p) continue;
      users.push({
        userId: p.userId,
        username: p.username,
        name: p.name ?? null,
        avatarUrl: resolveMediaUrl(p.avatarKey, null),
        verified: Boolean(p.verified),
        isPrivate: Boolean(p.isPrivate),
        followerCount: p.followerCount ?? 0,
        gainedFollowers: gainedMap.get(uid) ?? 0,
      });
    }

    // Backfill with popular public profiles if fewer than limit
    if (users.length < limit) {
      const alreadyIds = new Set<string>([...excludeSet, ...users.map((u) => u.userId)]);
      const extraProfiles = await getProfilesCollection(database)
        .find({
          userId: { $nin: Array.from(alreadyIds) },
          isBanned: { $ne: true },
          isPrivate: { $ne: true },
        })
        .sort({ followerCount: -1, createdAt: -1 })
        .limit(limit - users.length)
        .toArray();

      for (const p of extraProfiles) {
        users.push({
          userId: p.userId,
          username: p.username,
          name: p.name ?? null,
          avatarUrl: resolveMediaUrl(p.avatarKey, null),
          verified: Boolean(p.verified),
          isPrivate: Boolean(p.isPrivate),
          followerCount: p.followerCount ?? 0,
          gainedFollowers: 0,
        });
      }
    }

    return { users: users.slice(0, limit) };
  }

  async getKeyStatusForUsers(userIds: string[]): Promise<{ status: Record<string, boolean> }> {
    const unique = Array.from(new Set(userIds.filter(Boolean)));
    const status: Record<string, boolean> = {};
    for (const uid of unique) {
      status[uid] = false;
    }
    if (unique.length === 0) {
      return { status };
    }

    const docs = await getUserKeysCollection(getDb())
      .find({ userId: { $in: unique } }, { projection: { userId: 1 } })
      .toArray();
    for (const doc of docs) {
      if (doc.userId) {
        status[doc.userId] = true;
      }
    }
    return { status };
  }
}

export const defaultInternalService = new InternalService();
