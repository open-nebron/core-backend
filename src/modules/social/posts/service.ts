import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { PostRepository, defaultPostRepository } from './repository.js';
import { getCorePlatformConfig } from '../../../lib/platform-config.js';
import { PostLikeRepository, defaultPostLikeRepository } from '../likes/repository.js';
import { FollowRepository, defaultFollowRepository } from '../follows/repository.js';
import { SaveRepository, defaultSaveRepository } from '../saves/repository.js';
import { CommentService, defaultCommentService, type CommentResponse } from '../comments/service.js';
import {
  SocialEventPublisher,
  defaultSocialEventPublisher,
} from '../events.js';
import { getBlockedUserIds, isBlockedPair } from '../block-filter.js';
import {
  assertCanViewPrivateContent,
  getVisibleAuthorIds,
} from '../../privacy/visibility.js';
import {
  getProfilesCollection,
  getDb,
  getMongoClient,
  runInTransaction,
  type PostDocument,
  type ProfileDocument,
} from '../../../db/mongo.js';
import {
  NotFoundError,
  BlockedError,
  ForbiddenError,
  BadRequestError,
  NotPostAuthorError,
} from '../../../utils/errors.js';
import { computePublicUrl, resolveMediaUrl, isValidUserKey, headObject, deleteObject, ACCEPTED_IMAGE_TYPES } from '../../../lib/r2.js';
import { env } from '../../../config/env.js';
import { sanitizePostBody } from '../validate.js';
import { resolveAndRecordTokens, emitTokenEvents } from '../tokens.js';
import { defaultSocialSearchService } from '../../search/meili.service.js';
import { HashtagFollowAndModerationService } from '../hashtags/moderation.service.js';
import { getHashtagFollowsCollection, getPostsCollection } from '../../../db/mongo.js';
import { computeBlurhashForObjectKey } from '../../../lib/blurhash.js';

export interface AuthorSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
}

export interface PostResponse {
  id: string;
  body: string;
  imageKey?: string | null;
  imageUrl?: string | null;
  blurhash?: string | null;
  mentions: string[];
  hashtags: string[];
  likeCount: number;
  commentCount: number;
  saveCount: number;
  shareCount: number;
  likedByViewer: boolean;
  savedByViewer: boolean;
  savedAt?: string;
  comments?: CommentResponse[];
  viaBotId?: string | null;
  viaBotName?: string | null;
  createdAt: string;
  updatedAt?: string;
  author: AuthorSummary;
}

export interface HashtagPostsResponse {
  tag: string;
  postCount: number;
  data: PostResponse[];
  hasMore: boolean;
}

export interface TrendingHashtagItem {
  tag: string;
  postCount: number;
}

export class PostService {
  private repo: PostRepository;
  private likeRepo: PostLikeRepository;
  private followRepo: FollowRepository;
  private saveRepo: SaveRepository;
  private commentService: CommentService;
  private publisher: SocialEventPublisher;
  private customDb?: Db;
  private customClient?: MongoClient;

  constructor(
    repo?: PostRepository,
    likeRepo?: PostLikeRepository,
    followRepo?: FollowRepository,
    commentService?: CommentService,
    publisher?: SocialEventPublisher,
    customDb?: Db,
    customClient?: MongoClient,
    saveRepo?: SaveRepository
  ) {
    this.repo = repo ?? (customDb ? new PostRepository(customDb) : defaultPostRepository);
    this.likeRepo = likeRepo ?? (customDb ? new PostLikeRepository(customDb) : defaultPostLikeRepository);
    this.followRepo = followRepo ?? (customDb ? new FollowRepository(customDb) : defaultFollowRepository);
    this.saveRepo = saveRepo ?? (customDb ? new SaveRepository(customDb) : defaultSaveRepository);
    this.commentService = commentService ?? (customDb ? new CommentService(undefined, undefined, undefined, customDb, customClient, undefined, this.saveRepo) : defaultCommentService);
    this.publisher = publisher ?? defaultSocialEventPublisher;
    this.customDb = customDb;
    this.customClient = customClient;
  }

  private getProfilesCol() {
    return getProfilesCollection(this.customDb ?? getDb());
  }

  private parseObjectId(id: string): ObjectId {
    if (!ObjectId.isValid(id) || String(new ObjectId(id)) !== id) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }
    return new ObjectId(id);
  }

  async createPost(
    authorId: string,
    rawBody: string,
    imageKey?: string | null,
    viaBot?: { id: string; name?: string | null } | null
  ): Promise<PostResponse> {
    const body = sanitizePostBody(rawBody);
    if (!body || body.length < 1) {
      throw new BadRequestError('Post body must not be empty', 'empty_body');
    }
    if (body.length > 500) {
      throw new BadRequestError('Post body cannot exceed 500 characters', 'body_too_long');
    }

    let finalImageKey: string | null = null;
    let finalImageUrl: string | null = null;
    let finalBlurhash: string | null = null;

    if (imageKey) {
      if (!isValidUserKey(authorId, 'post', imageKey)) {
        throw new ForbiddenError(
          'Image key does not belong to the authenticated user',
          'forbidden'
        );
      }

      const meta = await headObject(imageKey);
      if (!meta) {
        throw new BadRequestError('Image does not exist in storage', 'object_not_found');
      }

      const ccfg = await getCorePlatformConfig();
      const maxPostImgBytes = ccfg.posts.maxImageMb * 1024 * 1024;
      if (meta.contentLength > maxPostImgBytes) {
        throw new BadRequestError(
          `Image exceeds maximum allowed size of ${ccfg.posts.maxImageMb} MB`,
          'file_too_large'
        );
      }

      if (!ACCEPTED_IMAGE_TYPES.includes(meta.contentType as any)) {
        throw new BadRequestError(
          `Unsupported image content type: ${meta.contentType}`,
          'unsupported_media_type'
        );
      }

      finalImageKey = imageKey;
      finalImageUrl = computePublicUrl(imageKey);
      finalBlurhash = await computeBlurhashForObjectKey(imageKey);
    }

    const { mentions, hashtags } = await resolveAndRecordTokens({
      body,
      authorId,
      contentType: 'post',
      db: this.customDb,
      emitEvents: false,
    });

    const modService = new HashtagFollowAndModerationService({
      db: this.customDb,
    });
    await modService.assertDropModeAllowed(hashtags);

    const now = new Date();
    let createdPost: any;

    await runInTransaction(this.customClient, async (session) => {
      createdPost = await this.repo.createPost(
        {
          authorId,
          body,
          imageKey: finalImageKey,
          imageUrl: finalImageUrl,
          blurhash: finalBlurhash,
          mentions,
          hashtags,
          likeCount: 0,
          commentCount: 0,
          saveCount: 0,
          shareCount: 0,
          ...(viaBot?.id ? { viaBotId: viaBot.id, viaBotName: viaBot.name ?? null } : {}),
          deleted: false,
          createdAt: now,
          updatedAt: now,
        },
        session
      );
      await this.repo.incrementProfilePostCount(authorId, session);
    });

    const postIdStr = createdPost._id.toString();
    await modService.enqueueBannedTagContent({
      type: 'post',
      contentId: postIdStr,
      authorId,
      hashtags,
      contentPreview: body,
    });
    await this.publisher.publishPostCreated({
      postId: postIdStr,
      authorId,
      body,
      hasImage: Boolean(finalImageKey),
      createdAt: now.toISOString(),
    });
    await defaultSocialSearchService.indexPost({
      id: postIdStr,
      authorId,
      body,
      hashtags,
      createdAt: now,
      likeCount: 0,
    });

    await emitTokenEvents({
      mentions,
      hashtags,
      body,
      authorId,
      contentType: 'post',
      contentId: postIdStr,
      contextPostId: postIdStr,
      db: this.customDb,
      publisher: this.publisher,
    });

    const authorProfile = await this.getProfilesCol().findOne({ userId: authorId });

    return {
      id: postIdStr,
      body: createdPost.body,
      imageKey: finalImageKey,
      imageUrl: finalImageUrl,
      blurhash: finalBlurhash,
      mentions,
      hashtags,
      likeCount: 0,
      commentCount: 0,
      saveCount: 0,
      shareCount: 0,
      likedByViewer: false,
      savedByViewer: false,
      comments: [],
      ...(viaBot?.id ? { viaBotId: viaBot.id, viaBotName: viaBot.name ?? null } : {}),
      createdAt: now.toISOString(),
      author: {
        userId: authorId,
        username: authorProfile?.username || 'unknown',
        name: authorProfile?.name ?? null,
        avatarUrl: authorProfile ? computePublicUrl(authorProfile.avatarKey, authorProfile.updatedAt) : null,
        verified: Boolean(authorProfile?.verified),
      },
    };
  }

  public async formatPostsList(
    viewerId: string,
    posts: PostDocument[],
    options: { excludeBanned?: boolean; likedAllTrue?: boolean; savedAllTrue?: boolean } = {}
  ): Promise<PostResponse[]> {
    if (posts.length === 0) return [];

    const authorIds = Array.from(new Set(posts.map((p) => p.authorId)));
    const profiles = await this.getProfilesCol()
      .find({ userId: { $in: authorIds } })
      .toArray();

    const profileMap = new Map<string, ProfileDocument>();
    for (const pr of profiles) {
      profileMap.set(pr.userId, pr);
    }

    const filteredPosts = options.excludeBanned
      ? posts.filter((p) => !profileMap.get(p.authorId)?.isBanned)
      : posts;
    if (filteredPosts.length === 0) return [];

    const postIds = filteredPosts.map((p) => p._id);
    const [likedSet, savedSet, commentsMap] = await Promise.all([
      options.likedAllTrue
        ? Promise.resolve(new Set(postIds.map((id) => id.toString())))
        : this.likeRepo.hasLikedBatch(viewerId, postIds),
      options.savedAllTrue
        ? Promise.resolve(new Set(postIds.map((id) => id.toString())))
        : this.saveRepo.hasSavedBatch('post', viewerId, postIds),
      this.commentService.getBatchRecentPreview(postIds, viewerId, 3),
    ]);

    return filteredPosts.map((p) => {
      const authorProfile = profileMap.get(p.authorId);
      const pid = p._id.toString();
      return {
        id: pid,
        body: p.body,
        imageKey: p.imageKey ?? null,
        imageUrl: resolveMediaUrl(p.imageKey, p.imageUrl),
        blurhash: p.blurhash ?? null,
        mentions: p.mentions ?? [],
        hashtags: p.hashtags ?? [],
        likeCount: p.likeCount ?? 0,
        commentCount: p.commentCount ?? 0,
        saveCount: p.saveCount ?? 0,
        shareCount: p.shareCount ?? 0,
        likedByViewer: options.likedAllTrue ? true : likedSet.has(pid),
        savedByViewer: options.savedAllTrue ? true : savedSet.has(pid),
        comments: commentsMap.get(pid) || [],
        ...(p.viaBotId ? { viaBotId: p.viaBotId, viaBotName: p.viaBotName ?? null } : {}),
        createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : new Date(p.createdAt).toISOString(),
        updatedAt: p.updatedAt instanceof Date ? p.updatedAt.toISOString() : new Date(p.updatedAt).toISOString(),
        author: {
          userId: p.authorId,
          username: authorProfile?.username || 'unknown',
          name: authorProfile?.name ?? null,
          avatarUrl: authorProfile ? computePublicUrl(authorProfile.avatarKey, authorProfile.updatedAt) : null,
          verified: Boolean(authorProfile?.verified),
        },
      };
    });
  }

  async getUserPosts(
    viewerId: string,
    targetUserId: string,
    limit: number = 20,
    before?: string
  ): Promise<PostResponse[]> {
    const isBlocked = await isBlockedPair(viewerId, targetUserId, this.customDb);
    if (isBlocked) {
      throw new BlockedError();
    }
    await assertCanViewPrivateContent(viewerId, targetUserId, undefined, this.customDb);

    const beforeDate = before ? new Date(before) : undefined;
    const posts = await this.repo.getUserPosts(targetUserId, limit, beforeDate);
    return this.formatPostsList(viewerId, posts);
  }

  async getPost(viewerId: string, postIdStr: string): Promise<PostResponse> {
    const postId = this.parseObjectId(postIdStr);

    const post = await this.repo.getPostById(postId);
    if (!post || post.deleted) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }

    const isBlocked = await isBlockedPair(viewerId, post.authorId, this.customDb);
    if (isBlocked) {
      throw new BlockedError();
    }
    await assertCanViewPrivateContent(viewerId, post.authorId, undefined, this.customDb);

    const [liked, saved, authorProfile, commentsPreview] = await Promise.all([
      this.likeRepo.findLike(postId, viewerId),
      this.saveRepo.hasSaved('post', viewerId, postId),
      this.getProfilesCol().findOne({ userId: post.authorId }),
      this.commentService.getRecentPreview(postId, viewerId, 3),
    ]);

    return {
      id: post._id.toString(),
      body: post.body,
      imageKey: post.imageKey ?? null,
      imageUrl: resolveMediaUrl(post.imageKey, post.imageUrl),
      blurhash: post.blurhash ?? null,
      mentions: post.mentions ?? [],
      hashtags: post.hashtags ?? [],
      likeCount: post.likeCount ?? 0,
      commentCount: post.commentCount ?? 0,
      saveCount: post.saveCount ?? 0,
      shareCount: post.shareCount ?? 0,
      likedByViewer: !!liked,
      savedByViewer: saved,
      comments: commentsPreview,
      createdAt: post.createdAt instanceof Date ? post.createdAt.toISOString() : new Date(post.createdAt).toISOString(),
      author: {
        userId: post.authorId,
        username: authorProfile?.username || 'unknown',
        name: authorProfile?.name ?? null,
        avatarUrl: authorProfile ? computePublicUrl(authorProfile.avatarKey, authorProfile.updatedAt) : null,
        verified: Boolean(authorProfile?.verified),
      },
    };
  }

  async deletePost(viewerId: string, postIdStr: string): Promise<void> {
    const postId = this.parseObjectId(postIdStr);

    const post = await this.repo.getPostById(postId);
    if (!post || post.deleted) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }

    if (post.authorId !== viewerId) {
      throw new NotPostAuthorError();
    }

    await runInTransaction(this.customClient, async (session) => {
      await this.repo.softDeletePost(postId, session);
      await this.repo.decrementProfilePostCount(post.authorId, session);
    });

    await this.publisher.publishPostDeleted({
      postId: postId.toString(),
      authorId: viewerId,
      at: new Date().toISOString(),
    });
    await defaultSocialSearchService.deletePost(postId.toString());
  }

  async adminDeletePost(postIdStr: string): Promise<void> {
    const postId = this.parseObjectId(postIdStr);

    const post = await this.repo.getPostById(postId);
    if (!post || post.deleted) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }

    await runInTransaction(this.customClient, async (session) => {
      await this.repo.softDeletePost(postId, session);
      await this.repo.decrementProfilePostCount(post.authorId, session);
    });

    await this.publisher.publishPostDeleted({
      postId: postId.toString(),
      authorId: post.authorId,
      at: new Date().toISOString(),
    });
    await defaultSocialSearchService.deletePost(postId.toString());
  }

  async getFeed(
    viewerId: string,
    limit: number = 20,
    before?: string,
    includeFollowedTags: boolean = false
  ): Promise<{ data: PostResponse[]; hasMore: boolean }> {
    const followingIds = await this.followRepo.getAllFollowingIds(viewerId);
    const allBlockedIds = await getBlockedUserIds(viewerId, undefined, this.customDb);
    const allowedIds = (followingIds || []).filter((id) => !allBlockedIds.has(id));
    const beforeDate = before ? new Date(before) : undefined;

    const rawFollowPosts =
      allowedIds.length > 0
        ? await this.repo.getFeedPosts(allowedIds, limit + 1, beforeDate)
        : [];

    let combined = rawFollowPosts;
    if (includeFollowedTags) {
      const modService = new HashtagFollowAndModerationService({ db: this.customDb });
      const [tagFollows, bannedSet] = await Promise.all([
        getHashtagFollowsCollection(this.customDb).find({ userId: viewerId }).toArray(),
        modService.getBannedTagSet(),
      ]);
      const activeTags = tagFollows.map((f) => f.tag).filter((t) => !bannedSet.has(t));
      if (activeTags.length > 0) {
        const tagFilter: Record<string, any> = {
          deleted: false,
          hashtags:
            bannedSet.size > 0
              ? { $in: activeTags, $nin: Array.from(bannedSet) }
              : { $in: activeTags },
          authorId: { $nin: [viewerId, ...Array.from(allBlockedIds)] },
        };
        if (beforeDate) {
          tagFilter.createdAt = { $lt: beforeDate };
        }
        const tagPosts = await getPostsCollection(this.customDb)
          .find(tagFilter)
          .sort({ createdAt: -1, _id: -1 })
          .limit(limit + 1)
          .toArray();

        const seen = new Map<string, (typeof rawFollowPosts)[0]>();
        for (const p of [...rawFollowPosts, ...tagPosts]) {
          seen.set(p._id.toString(), p);
        }
        combined = Array.from(seen.values()).sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      }
    }

    const hasMore = combined.length > limit;
    const posts = hasMore ? combined.slice(0, limit) : combined;

    if (posts.length === 0) {
      return { data: [], hasMore: false };
    }

    const data = await this.formatPostsList(viewerId, posts);
    return { data, hasMore };
  }

  async editPost(
    viewerId: string,
    postIdStr: string,
    patch: { body?: string; removeImage?: boolean }
  ): Promise<PostResponse> {
    const postId = this.parseObjectId(postIdStr);

    const post = await this.repo.getPostById(postId);
    if (!post) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }
    if (post.deleted) {
      throw new BadRequestError('Cannot edit deleted post', 'post_deleted');
    }

    if (post.authorId !== viewerId) {
      throw new NotPostAuthorError();
    }

    if (patch.body === undefined && patch.removeImage === undefined) {
      throw new BadRequestError('At least one of body or removeImage must be provided', 'invalid_request');
    }

    let tokenFields: { mentions?: string[]; hashtags?: string[] } = {};
    if (patch.body !== undefined) {
      tokenFields = await resolveAndRecordTokens({
        body: patch.body,
        authorId: viewerId,
        contentType: 'post',
        db: this.customDb,
        emitEvents: false,
      });
    }

    if (patch.removeImage && post.imageKey) {
      await deleteObject(post.imageKey).catch(() => {});
    }

    const updated = await this.repo.updatePost(postId, {
      ...patch,
      ...tokenFields,
    });
    if (!updated) {
      throw new NotFoundError('Post not found', 'post_not_found');
    }

    await this.publisher.publishPostEdited({
      postId: postId.toString(),
      authorId: viewerId,
      body: updated.body,
      hasImage: Boolean(updated.imageKey),
      at: (updated.updatedAt || new Date()).toISOString(),
    });
    await this.publisher.publishPostUpdated({
      postId: postId.toString(),
      body: updated.body,
      hashtags: updated.hashtags ?? [],
      editedAt: (updated.updatedAt || new Date()).toISOString(),
    });
    await defaultSocialSearchService.updatePost(
      postId.toString(),
      updated.body,
      updated.hashtags ?? []
    );

    if (patch.body !== undefined && tokenFields.mentions && tokenFields.hashtags) {
      await emitTokenEvents({
        mentions: tokenFields.mentions,
        hashtags: tokenFields.hashtags,
        body: updated.body,
        authorId: viewerId,
        contentType: 'post',
        contentId: postIdStr,
        contextPostId: postIdStr,
        db: this.customDb,
        publisher: this.publisher,
        previousMentions: post.mentions ?? [],
      });
    }

    const [liked, saved, authorProfile, commentsPreview] = await Promise.all([
      this.likeRepo.findLike(postId, viewerId),
      this.saveRepo.hasSaved('post', viewerId, postId),
      this.getProfilesCol().findOne({ userId: post.authorId }),
      this.commentService.getRecentPreview(postId, viewerId, 3),
    ]);

    return {
      id: updated._id.toString(),
      body: updated.body,
      imageKey: updated.imageKey ?? null,
      imageUrl: resolveMediaUrl(updated.imageKey, updated.imageUrl),
      blurhash: updated.blurhash ?? null,
      mentions: updated.mentions ?? [],
      hashtags: updated.hashtags ?? [],
      likeCount: updated.likeCount ?? 0,
      commentCount: updated.commentCount ?? 0,
      saveCount: updated.saveCount ?? 0,
      shareCount: updated.shareCount ?? 0,
      likedByViewer: !!liked,
      savedByViewer: saved,
      comments: commentsPreview,
      createdAt: updated.createdAt instanceof Date ? updated.createdAt.toISOString() : new Date(updated.createdAt).toISOString(),
      updatedAt: updated.updatedAt instanceof Date ? updated.updatedAt.toISOString() : new Date(updated.updatedAt).toISOString(),
      author: {
        userId: post.authorId,
        username: authorProfile?.username || 'unknown',
        name: authorProfile?.name ?? null,
        avatarUrl: authorProfile ? computePublicUrl(authorProfile.avatarKey, authorProfile.updatedAt) : null,
        verified: Boolean(authorProfile?.verified),
      },
    };
  }

  async getPopular(viewerId: string, limit: number = 20): Promise<PostResponse[]> {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const candidatePosts = await this.repo.getPopularPosts(sevenDaysAgo, limit * 3);
    if (candidatePosts.length === 0) return [];

    const authorIds = Array.from(new Set(candidatePosts.map((p) => p.authorId)));
    const [blockedIds, privateProfiles] = await Promise.all([
      getBlockedUserIds(viewerId, authorIds, this.customDb),
      this.getProfilesCol()
        .find({ userId: { $in: authorIds }, isPrivate: true }, { projection: { userId: 1 } })
        .toArray(),
    ]);
    const privateIds = new Set(privateProfiles.map((p) => p.userId));
    const allowedPosts = candidatePosts
      .filter((p) => !blockedIds.has(p.authorId) && !privateIds.has(p.authorId))
      .slice(0, limit);

    return this.formatPostsList(viewerId, allowedPosts);
  }

  async getViewerLikedPosts(
    viewerId: string,
    limit: number = 20,
    before?: string
  ): Promise<PostResponse[]> {
    const beforeDate = before ? new Date(before) : undefined;
    const likes = await this.likeRepo.getUserLikes(viewerId, limit * 3, beforeDate);
    if (likes.length === 0) return [];

    const postIds = likes.map((l) => l.postId);
    const posts = await this.repo.getPostsByIds(postIds);
    if (posts.length === 0) return [];

    const postMap = new Map<string, typeof posts[0]>();
    for (const p of posts) {
      postMap.set(p._id.toString(), p);
    }

    const orderedPosts: typeof posts = [];
    for (const l of likes) {
      const post = postMap.get(l.postId.toString());
      if (post) {
        orderedPosts.push(post);
      }
    }

    const authorIds = Array.from(new Set(orderedPosts.map((p) => p.authorId)));
    const blockedIds = await getBlockedUserIds(viewerId, authorIds, this.customDb);
    const allowedPosts = orderedPosts
      .filter((p) => !blockedIds.has(p.authorId))
      .slice(0, limit);

    return this.formatPostsList(viewerId, allowedPosts, { likedAllTrue: true });
  }

  async getPostsByHashtag(
    viewerId: string,
    rawTag: string,
    limit: number = 20,
    before?: string,
    tab: 'recent' | 'top' | 'media' = 'recent'
  ): Promise<HashtagPostsResponse> {
    const tag = rawTag.replace(/^#/, '').trim().toLowerCase();
    const blockedIds = await getBlockedUserIds(viewerId, undefined, this.customDb);
    const excluded = Array.from(blockedIds);
    const beforeDate = before ? new Date(before) : undefined;

    const [rawPosts, postCount] = await Promise.all([
      this.repo.getPostsByHashtag(tag, tab === 'recent' ? limit * 3 + 1 : 200, beforeDate, excluded),
      this.repo.countPostsByHashtag(tag, excluded),
    ]);

    const visibleAuthorIds = await getVisibleAuthorIds(
      viewerId,
      rawPosts.map((p) => p.authorId),
      this.customDb
    );
    let visiblePosts = rawPosts.filter((p) => visibleAuthorIds.has(p.authorId));
    if (tab === 'media') {
      visiblePosts = visiblePosts.filter((p) => Boolean(p.imageKey));
    } else if (tab === 'top') {
      visiblePosts = [...visiblePosts].sort((a, b) => {
        const engA =
          (a.likeCount ?? 0) + (a.commentCount ?? 0) * 2 + (a.shareCount ?? 0) * 3 + (a.saveCount ?? 0) * 2;
        const engB =
          (b.likeCount ?? 0) + (b.commentCount ?? 0) * 2 + (b.shareCount ?? 0) * 3 + (b.saveCount ?? 0) * 2;
        if (engB !== engA) return engB - engA;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
    }
    const hasMore = visiblePosts.length > limit;
    const posts = hasMore ? visiblePosts.slice(0, limit) : visiblePosts;
    const data = await this.formatPostsList(viewerId, posts, { excludeBanned: true });

    return {
      tag,
      postCount,
      data,
      hasMore,
    };
  }

  async getTrendingHashtags(
    viewerId: string,
    limit: number = 10
  ): Promise<TrendingHashtagItem[]> {
    const modService = new HashtagFollowAndModerationService({ db: this.customDb });
    const [blockedIds, bannedSet] = await Promise.all([
      getBlockedUserIds(viewerId, undefined, this.customDb),
      modService.getBannedTagSet(),
    ]);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const raw = await this.repo.getTrendingHashtags(
      sevenDaysAgo,
      limit + bannedSet.size,
      Array.from(blockedIds)
    );
    return raw.filter((item) => !bannedSet.has(item.tag.toLowerCase())).slice(0, limit);
  }
}

export const defaultPostService = new PostService();
