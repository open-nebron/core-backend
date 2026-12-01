import type { FastifyReply } from 'fastify';
import type { Db } from 'mongodb';
import {
  getDb,
  getFollowRequestsCollection,
  getFollowsCollection,
  getProfilesCollection,
} from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { PrivateAccountError } from '../../utils/errors.js';

export async function invalidateChatPermCache(userId: string): Promise<void> {
  try {
    const redis = getRedisClient();
    const [k1, k2] = await Promise.all([
      redis.keys(`chat-perm:*:${userId}`),
      redis.keys(`chat-perm:${userId}:*`),
    ]);
    const all = Array.from(new Set([...k1, ...k2]));
    if (all.length > 0) {
      await redis.del(...all);
    }
  } catch {
    // Best-effort cache invalidation
  }
}

export interface ViewerTargetRelation {
  isSelf: boolean;
  isFollowing: boolean;
  isFollowedBy: boolean;
  hasPendingRequest: boolean;
  pendingRequestId: string | null;
}

export async function isViewerAdmin(
  viewerId: string | null | undefined,
  customDb?: Db
): Promise<boolean> {
  if (!viewerId) return false;
  const db = customDb ?? getDb();
  const doc = await getProfilesCollection(db).findOne(
    { userId: viewerId },
    { projection: { isAdmin: 1 } }
  );
  return Boolean(doc?.isAdmin);
}

export async function getViewerRelationToTarget(
  viewerId: string | null | undefined,
  targetId: string,
  customDb?: Db
): Promise<ViewerTargetRelation> {
  if (!viewerId) {
    return {
      isSelf: false,
      isFollowing: false,
      isFollowedBy: false,
      hasPendingRequest: false,
      pendingRequestId: null,
    };
  }
  if (viewerId === targetId) {
    return {
      isSelf: true,
      isFollowing: false,
      isFollowedBy: false,
      hasPendingRequest: false,
      pendingRequestId: null,
    };
  }

  let db: Db | undefined = customDb;
  if (!db) {
    try {
      db = getDb();
    } catch {
      return {
        isSelf: false,
        isFollowing: false,
        isFollowedBy: false,
        hasPendingRequest: false,
        pendingRequestId: null,
      };
    }
  }
  const [fToTarget, fFromTarget, pendingReq] = await Promise.all([
    getFollowsCollection(db).findOne({ followerId: viewerId, followingId: targetId }),
    getFollowsCollection(db).findOne({ followerId: targetId, followingId: viewerId }),
    getFollowRequestsCollection(db).findOne({
      requesterId: viewerId,
      targetId,
      status: 'pending',
    }),
  ]);

  return {
    isSelf: false,
    isFollowing: Boolean(fToTarget),
    isFollowedBy: Boolean(fFromTarget),
    hasPendingRequest: Boolean(pendingReq),
    pendingRequestId: pendingReq ? pendingReq._id.toString() : null,
  };
}

export async function canViewPrivateContent(
  viewerId: string | null | undefined,
  targetUserId: string,
  customDb?: Db
): Promise<boolean> {
  if (viewerId && viewerId === targetUserId) {
    return true;
  }

  let db: Db | undefined = customDb;
  if (!db) {
    try {
      db = getDb();
    } catch {
      return true;
    }
  }
  const target = await getProfilesCollection(db).findOne(
    { userId: targetUserId },
    { projection: { isPrivate: 1 } }
  );

  if (!target || !target.isPrivate) {
    return true;
  }

  if (!viewerId) {
    return false;
  }

  const follow = await getFollowsCollection(db).findOne({
    followerId: viewerId,
    followingId: targetUserId,
  });
  if (follow) {
    return true;
  }

  return isViewerAdmin(viewerId, db);
}

export async function assertCanViewPrivateContent(
  viewerId: string | null | undefined,
  targetUserId: string,
  reply?: FastifyReply,
  customDb?: Db
): Promise<void> {
  const allowed = await canViewPrivateContent(viewerId, targetUserId, customDb);
  if (!allowed) {
    if (reply) {
      reply.header('X-Private-Account', '1');
    }
    throw new PrivateAccountError();
  }
}

/**
 * Given a list of authorIds, returns the Set of authorIds whose content
 * the viewer is allowed to see (public accounts, self, or followed private accounts).
 * Admin viewers see all authors.
 */
export async function getVisibleAuthorIds(
  viewerId: string | null | undefined,
  authorIds: string[],
  customDb?: Db
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(authorIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Set();

  const db = customDb ?? getDb();
  if (viewerId && (await isViewerAdmin(viewerId, db))) {
    return new Set(uniqueIds);
  }

  const profiles = await getProfilesCollection(db)
    .find({ userId: { $in: uniqueIds } }, { projection: { userId: 1, isPrivate: 1 } })
    .toArray();

  const privateIds: string[] = [];
  const visible = new Set<string>();

  for (const p of profiles) {
    if (p.userId === viewerId || !p.isPrivate) {
      visible.add(p.userId);
    } else {
      privateIds.push(p.userId);
    }
  }

  if (viewerId && privateIds.length > 0) {
    const follows = await getFollowsCollection(db)
      .find(
        { followerId: viewerId, followingId: { $in: privateIds } },
        { projection: { followingId: 1 } }
      )
      .toArray();
    for (const f of follows) {
      visible.add(f.followingId);
    }
  }

  return visible;
}
