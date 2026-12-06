import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { FollowRepository, defaultFollowRepository } from './repository.js';
import {
  SocialEventPublisher,
  defaultSocialEventPublisher,
} from '../events.js';
import { defaultEventPublisher } from '../../events/publisher.js';
import { getBlockedUserIds, isBlockedPair } from '../block-filter.js';
import {
  getProfilesCollection,
  getFollowSourcesCollection,
  getFollowRequestsCollection,
  getLiveStreamsCollection,
  getUnfollowEventsCollection,
  getDb,
  getMongoClient,
  runInTransaction,
  type ProfileDocument,
  type FollowSourceType,
} from '../../../db/mongo.js';
import { getRedisClient } from '../../../db/redis.js';
import {
  SelfFollowNotAllowedError,
  BlockedError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from '../../../utils/errors.js';
import { assertCanViewPrivateContent, invalidateChatPermCache } from '../../privacy/visibility.js';
import { computePublicUrl } from '../../../lib/r2.js';

export interface UserFollowItem {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isFollowingViewer: boolean;
  isFollowedByViewer?: boolean;
}

export interface UserSuggestionItem {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  followerCount: number;
}

export interface FollowActionResult {
  status: 'following' | 'requested';
  requestId?: string;
}

export interface FollowStatusResult {
  isFollowing: boolean;
  isPrivate: boolean;
  hasPendingRequest: boolean;
  pendingRequestId: string | null;
  isFollowedByThem: boolean;
}

export interface FollowRequestUserSummary {
  userId: string;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  followerCount: number;
  isPrivate: boolean;
}

export interface IncomingFollowRequestItem {
  id: string;
  requester: FollowRequestUserSummary;
  createdAt: string;
}

export interface OutgoingFollowRequestItem {
  id: string;
  target: FollowRequestUserSummary;
  createdAt: string;
}

export class FollowService {
  private repo: FollowRepository;
  private publisher: SocialEventPublisher;
  private customDb?: Db;
  private customClient?: MongoClient;

  constructor(
    repo?: FollowRepository,
    publisher?: SocialEventPublisher,
    customDb?: Db,
    customClient?: MongoClient
  ) {
    this.repo = repo ?? defaultFollowRepository;
    this.publisher = publisher ?? defaultSocialEventPublisher;
    this.customDb = customDb;
    this.customClient = customClient;
  }

  private getProfilesCol() {
    return getProfilesCollection(this.customDb ?? getDb());
  }

  private getFollowRequestsCol() {
    return getFollowRequestsCollection(this.customDb ?? getDb());
  }

  async followUser(
    followerId: string,
    followingId: string,
    source: FollowSourceType = 'other'
  ): Promise<FollowActionResult> {
    if (followerId === followingId) {
      throw new SelfFollowNotAllowedError();
    }

    const targetProfile = await this.getProfilesCol().findOne({ userId: followingId });
    if (!targetProfile) {
      throw new NotFoundError('User not found', 'user_not_found');
    }

    const isBlocked = await isBlockedPair(followerId, followingId, this.customDb);
    if (isBlocked) {
      throw new BlockedError();
    }

    const existingFollow = await this.repo.findFollow(followerId, followingId);
    if (existingFollow) {
      return { status: 'following' };
    }

    if (targetProfile.isPrivate) {
      const reqCol = this.getFollowRequestsCol();
      const existingReq = await reqCol.findOne({
        requesterId: followerId,
        targetId: followingId,
        status: 'pending',
      });
      if (existingReq) {
        throw new ConflictError('Follow request already pending', 'request_pending');
      }

      const now = new Date();
      const insertRes = await reqCol.insertOne({
        requesterId: followerId,
        targetId: followingId,
        status: 'pending',
        createdAt: now,
        reviewedAt: null,
      });
      const requestId = insertRes.insertedId.toString();

      await defaultEventPublisher.publishFollowRequestCreated({
        requestId,
        requesterId: followerId,
        targetId: followingId,
        at: now.toISOString(),
      });

      const requesterProfile = await this.getProfilesCol().findOne({ userId: followerId });
      await defaultEventPublisher.publishToUserWs(followingId, {
        type: 'follow_request.new',
        payload: {
          requestId,
          requesterId: followerId,
          requesterUsername: requesterProfile?.username ?? 'user',
          requesterName: requesterProfile?.name ?? null,
          requesterAvatarUrl: requesterProfile
            ? computePublicUrl(requesterProfile.avatarKey, requesterProfile.updatedAt)
            : null,
        },
      });

      return { status: 'requested', requestId };
    }

    let inserted = false;
    await runInTransaction(this.customClient, async (session) => {
      const existing = await this.repo.findFollow(followerId, followingId);
      if (existing) {
        return;
      }
      inserted = await this.repo.createFollow(followerId, followingId, session);
      if (inserted) {
        await this.repo.incrementCounters(followerId, followingId, session);
      }
    });

    if (inserted) {
      if (!targetProfile.isPrivate && Boolean(targetProfile.enableCreatorStudio)) {
        try {
          await getFollowSourcesCollection(this.customDb ?? getDb()).insertOne({
            followerId,
            followingId,
            source,
            at: new Date(),
          });
        } catch {
          // Best-effort non-blocking follow source tracking
        }
      }

      await this.publisher.publishUserFollowed({
        followerId,
        followingId,
        at: new Date().toISOString(),
      });
      await invalidateChatPermCache(followerId);

      // Notify active live stream room if the followed creator is currently live
      try {
        const activeLive = await getLiveStreamsCollection(this.customDb ?? getDb()).findOne({
          hostId: followingId,
          status: 'live',
        });
        if (activeLive?._id) {
          const followerProfile = await this.getProfilesCol().findOne({ userId: followerId });
          await getRedisClient().publish(
            `ws:live:${String(activeLive._id)}`,
            JSON.stringify({
              type: 'live.new_follower',
              payload: {
                streamId: String(activeLive._id),
                userId: followerId,
                username: followerProfile?.username ?? 'user',
                name: followerProfile?.name ?? null,
                avatarUrl: followerProfile
                  ? computePublicUrl(followerProfile.avatarKey, followerProfile.updatedAt)
                  : null,
                at: new Date().toISOString(),
              },
            })
          );
        }
      } catch {
        // Non-blocking live follower broadcast
      }
    }

    return { status: 'following' };
  }

  async unfollowUser(followerId: string, followingId: string): Promise<void> {
    let deleted = false;
    await runInTransaction(this.customClient, async (session) => {
      const existing = await this.repo.findFollow(followerId, followingId);
      if (!existing) {
        return;
      }
      deleted = await this.repo.deleteFollow(followerId, followingId, session);
      if (deleted) {
        await this.repo.decrementCounters(followerId, followingId, session);
      }
    });

    if (deleted) {
      try {
        await getUnfollowEventsCollection(this.customDb ?? getDb()).insertOne({
          followerId,
          followingId,
          at: new Date(),
        });
      } catch {
        // Best-effort non-blocking unfollow tracking
      }

      await this.publisher.publishUserUnfollowed({
        followerId,
        followingId,
        at: new Date().toISOString(),
      });
      await invalidateChatPermCache(followerId);
    }
  }

  async getFollowers(
    viewerId: string,
    targetUserId: string,
    limit: number = 30,
    before?: string
  ): Promise<UserFollowItem[]> {
    await assertCanViewPrivateContent(viewerId, targetUserId, undefined, this.customDb);
    const beforeDate = before ? new Date(before) : undefined;
    const followDocs = await this.repo.getFollowers(targetUserId, limit, beforeDate);
    if (followDocs.length === 0) return [];

    const followerIds = followDocs.map((d) => d.followerId);
    const blockedUserIds = await getBlockedUserIds(viewerId, followerIds, this.customDb);
    const visibleFollowerIds = followerIds.filter((id) => !blockedUserIds.has(id));

    if (visibleFollowerIds.length === 0) return [];

    const profiles = await this.getProfilesCol()
      .find({ userId: { $in: visibleFollowerIds } })
      .toArray();

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const isFollowingViewerSet = await this.repo.isFollowingBatch(viewerId, visibleFollowerIds);

    return visibleFollowerIds.map((userId) => {
      const p = profileMap.get(userId);
      const isFollowed = isFollowingViewerSet.has(userId);
      return {
        userId,
        username: p?.username || 'unknown',
        name: p?.name ?? null,
        avatarUrl: p ? computePublicUrl(p.avatarKey, p.updatedAt) : null,
        verified: Boolean(p?.verified),
        isFollowingViewer: isFollowed,
        isFollowedByViewer: isFollowed,
      };
    });
  }

  async getFollowing(
    viewerId: string,
    targetUserId: string,
    limit: number = 30,
    before?: string
  ): Promise<UserFollowItem[]> {
    await assertCanViewPrivateContent(viewerId, targetUserId, undefined, this.customDb);
    const beforeDate = before ? new Date(before) : undefined;
    const followDocs = await this.repo.getFollowing(targetUserId, limit, beforeDate);
    if (followDocs.length === 0) return [];

    const followingIds = followDocs.map((d) => d.followingId);
    const blockedUserIds = await getBlockedUserIds(viewerId, followingIds, this.customDb);
    const visibleFollowingIds = followingIds.filter((id) => !blockedUserIds.has(id));

    if (visibleFollowingIds.length === 0) return [];

    const profiles = await this.getProfilesCol()
      .find({ userId: { $in: visibleFollowingIds } })
      .toArray();

    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const isFollowingViewerSet = await this.repo.isFollowingBatch(viewerId, visibleFollowingIds);

    return visibleFollowingIds.map((userId) => {
      const p = profileMap.get(userId);
      const isFollowed = isFollowingViewerSet.has(userId);
      return {
        userId,
        username: p?.username || 'unknown',
        name: p?.name ?? null,
        avatarUrl: p ? computePublicUrl(p.avatarKey, p.updatedAt) : null,
        verified: Boolean(p?.verified),
        isFollowingViewer: isFollowed,
        isFollowedByViewer: isFollowed,
      };
    });
  }

  async getSuggestions(
    viewerId: string,
    limit: number = 10
  ): Promise<UserSuggestionItem[]> {
    const followingIds = await this.repo.getFollowingIds(viewerId);
    const blockedUserIds = await getBlockedUserIds(viewerId, undefined, this.customDb);

    const excludeSet = new Set<string>([viewerId, ...followingIds, ...blockedUserIds]);
    const candidates = await this.repo.getSuggestions(Array.from(excludeSet), limit);

    return candidates.map((p) => ({
      userId: p.userId,
      username: p.username,
      name: p.name ?? null,
      avatarUrl: computePublicUrl(p.avatarKey, p.updatedAt),
      verified: Boolean(p.verified),
      followerCount: p.followerCount ?? 0,
    }));
  }

  async getFollowStatus(viewerId: string, targetUserId: string): Promise<FollowStatusResult> {
    const targetProfile = await this.getProfilesCol().findOne({ userId: targetUserId });
    if (!targetProfile) {
      throw new NotFoundError('User not found', 'user_not_found');
    }

    const [followDoc, reverseFollowDoc, pendingReq] = await Promise.all([
      this.repo.findFollow(viewerId, targetUserId),
      this.repo.findFollow(targetUserId, viewerId),
      this.getFollowRequestsCol().findOne({
        requesterId: viewerId,
        targetId: targetUserId,
        status: 'pending',
      }),
    ]);

    return {
      isFollowing: Boolean(followDoc),
      isPrivate: Boolean(targetProfile.isPrivate),
      hasPendingRequest: Boolean(pendingReq),
      pendingRequestId: pendingReq ? pendingReq._id.toString() : null,
      isFollowedByThem: Boolean(reverseFollowDoc),
    };
  }

  async listIncomingRequests(
    targetId: string,
    limit: number = 30,
    before?: string
  ): Promise<{ data: IncomingFollowRequestItem[]; hasMore: boolean }> {
    const query: Record<string, unknown> = { targetId, status: 'pending' };
    if (before) {
      const dt = new Date(before);
      if (!Number.isNaN(dt.getTime())) {
        query.createdAt = { $lt: dt };
      }
    }

    const docs = await this.getFollowRequestsCol()
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = docs.slice(0, limit);
    if (slice.length === 0) return { data: [], hasMore: false };

    const requesterIds = slice.map((d) => d.requesterId);
    const profiles = await this.getProfilesCol()
      .find({ userId: { $in: requesterIds } })
      .toArray();
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    const data: IncomingFollowRequestItem[] = slice.map((req) => {
      const p = profileMap.get(req.requesterId);
      return {
        id: req._id.toString(),
        requester: {
          userId: req.requesterId,
          username: p?.username || 'unknown',
          name: p?.name ?? null,
          avatarUrl: p ? computePublicUrl(p.avatarKey, p.updatedAt) : null,
          verified: Boolean(p?.verified),
          followerCount: p?.followerCount ?? 0,
          isPrivate: Boolean(p?.isPrivate),
        },
        createdAt: req.createdAt.toISOString(),
      };
    });

    return { data, hasMore };
  }

  async listOutgoingRequests(
    requesterId: string,
    limit: number = 30,
    before?: string
  ): Promise<{ data: OutgoingFollowRequestItem[]; hasMore: boolean }> {
    const query: Record<string, unknown> = { requesterId, status: 'pending' };
    if (before) {
      const dt = new Date(before);
      if (!Number.isNaN(dt.getTime())) {
        query.createdAt = { $lt: dt };
      }
    }

    const docs = await this.getFollowRequestsCol()
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = docs.slice(0, limit);
    if (slice.length === 0) return { data: [], hasMore: false };

    const targetIds = slice.map((d) => d.targetId);
    const profiles = await this.getProfilesCol()
      .find({ userId: { $in: targetIds } })
      .toArray();
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));

    const data: OutgoingFollowRequestItem[] = slice.map((req) => {
      const p = profileMap.get(req.targetId);
      return {
        id: req._id.toString(),
        target: {
          userId: req.targetId,
          username: p?.username || 'unknown',
          name: p?.name ?? null,
          avatarUrl: p ? computePublicUrl(p.avatarKey, p.updatedAt) : null,
          verified: Boolean(p?.verified),
          followerCount: p?.followerCount ?? 0,
          isPrivate: Boolean(p?.isPrivate),
        },
        createdAt: req.createdAt.toISOString(),
      };
    });

    return { data, hasMore };
  }

  async approveFollowRequest(viewerId: string, requestId: string): Promise<void> {
    let oid: ObjectId;
    try {
      oid = new ObjectId(requestId);
    } catch {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    const reqCol = this.getFollowRequestsCol();
    const reqDoc = await reqCol.findOne({ _id: oid });
    if (!reqDoc || reqDoc.status !== 'pending') {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    if (reqDoc.targetId !== viewerId) {
      throw new ForbiddenError('You are not the target of this follow request', 'not_request_target');
    }

    const blocked = await isBlockedPair(reqDoc.requesterId, viewerId, this.customDb);
    if (blocked) {
      throw new ForbiddenError('Cannot approve follow request due to block', 'blocked');
    }

    let inserted = false;
    await runInTransaction(this.customClient, async (session) => {
      const existing = await this.repo.findFollow(reqDoc.requesterId, viewerId);
      if (!existing) {
        inserted = await this.repo.createFollow(reqDoc.requesterId, viewerId, session);
        if (inserted) {
          await this.repo.incrementCounters(reqDoc.requesterId, viewerId, session);
        }
      }
      await reqCol.deleteOne({ _id: oid }, { session });
    });

    const at = new Date().toISOString();
    await defaultEventPublisher.publishFollowRequestApproved({
      requestId,
      requesterId: reqDoc.requesterId,
      targetId: viewerId,
      at,
    });

    if (inserted) {
      await this.publisher.publishUserFollowed({
        followerId: reqDoc.requesterId,
        followingId: viewerId,
        at,
      });
    }

    const targetProfile = await this.getProfilesCol().findOne({ userId: viewerId });
    await defaultEventPublisher.publishToUserWs(reqDoc.requesterId, {
      type: 'follow_request.approved',
      payload: {
        target: {
          userId: viewerId,
          username: targetProfile?.username ?? 'user',
          name: targetProfile?.name ?? null,
          avatarUrl: targetProfile
            ? computePublicUrl(targetProfile.avatarKey, targetProfile.updatedAt)
            : null,
        },
      },
    });
  }

  async cancelFollowRequest(viewerId: string, requestId: string): Promise<void> {
    let oid: ObjectId;
    try {
      oid = new ObjectId(requestId);
    } catch {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    const reqCol = this.getFollowRequestsCol();
    const reqDoc = await reqCol.findOne({ _id: oid });
    if (!reqDoc || reqDoc.status !== 'pending') {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    if (reqDoc.targetId !== viewerId) {
      throw new ForbiddenError('You are not the target of this follow request', 'not_request_target');
    }

    await reqCol.deleteOne({ _id: oid });

    await defaultEventPublisher.publishFollowRequestCancelled({
      requestId,
      requesterId: reqDoc.requesterId,
      targetId: viewerId,
      at: new Date().toISOString(),
    });
  }

  async withdrawFollowRequest(viewerId: string, requestId: string): Promise<void> {
    let oid: ObjectId;
    try {
      oid = new ObjectId(requestId);
    } catch {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    const reqCol = this.getFollowRequestsCol();
    const reqDoc = await reqCol.findOne({ _id: oid });
    if (!reqDoc || reqDoc.status !== 'pending') {
      throw new NotFoundError('Follow request not found', 'request_not_found');
    }

    if (reqDoc.requesterId !== viewerId) {
      throw new ForbiddenError('You are not the owner of this follow request', 'not_request_owner');
    }

    await reqCol.deleteOne({ _id: oid });

    await defaultEventPublisher.publishFollowRequestWithdrawn({
      requestId,
      requesterId: viewerId,
      targetId: reqDoc.targetId,
      at: new Date().toISOString(),
    });
  }

  async acceptAllPendingForUser(targetId: string): Promise<number> {
    const reqCol = this.getFollowRequestsCol();
    const pendingDocs = await reqCol.find({ targetId, status: 'pending' }).toArray();
    if (pendingDocs.length === 0) return 0;

    const targetProfile = await this.getProfilesCol().findOne({ userId: targetId });
    const targetSummary = {
      userId: targetId,
      username: targetProfile?.username ?? 'user',
      name: targetProfile?.name ?? null,
      avatarUrl: targetProfile
        ? computePublicUrl(targetProfile.avatarKey, targetProfile.updatedAt)
        : null,
    };

    let acceptedCount = 0;
    for (const reqDoc of pendingDocs) {
      const blocked = await isBlockedPair(reqDoc.requesterId, targetId, this.customDb);
      if (blocked) {
        await reqCol.deleteOne({ _id: reqDoc._id });
        continue;
      }

      let inserted = false;
      await runInTransaction(this.customClient, async (session) => {
        const existing = await this.repo.findFollow(reqDoc.requesterId, targetId);
        if (!existing) {
          inserted = await this.repo.createFollow(reqDoc.requesterId, targetId, session);
          if (inserted) {
            await this.repo.incrementCounters(reqDoc.requesterId, targetId, session);
          }
        }
        await reqCol.deleteOne({ _id: reqDoc._id }, { session });
      });

      if (inserted) {
        acceptedCount += 1;
        await this.publisher.publishUserFollowed({
          followerId: reqDoc.requesterId,
          followingId: targetId,
          at: new Date().toISOString(),
        });
        await defaultEventPublisher.publishToUserWs(reqDoc.requesterId, {
          type: 'follow_request.approved',
          payload: { target: targetSummary, autoAccepted: true },
        });
      }
    }

    return acceptedCount;
  }
}

export const defaultFollowService = new FollowService();
