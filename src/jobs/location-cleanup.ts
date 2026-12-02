import type { Db } from 'mongodb';
import { getDb, getLocationSharesCollection } from '../db/mongo.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../modules/events/publisher.js';

export interface LocationCleanupResult {
  updatedCount: number;
}

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
let cleanupTimer: NodeJS.Timeout | null = null;

/**
 * Marks expired live location shares (liveUntil < now, revoked = false) as revoked
 * and emits core.location.live_stopped events for active listeners.
 */
export async function cleanupExpiredLiveShares(
  batchSize = 200,
  customDb?: Db,
  publisher: RedisStreamsEventPublisher = defaultEventPublisher
): Promise<LocationCleanupResult> {
  const collection = getLocationSharesCollection(customDb ?? getDb());
  const now = new Date();
  let updatedCount = 0;

  while (true) {
    const expired = await collection
      .find({
        liveUntil: { $ne: null, $lt: now },
        revoked: false,
      })
      .sort({ liveUntil: 1 })
      .limit(batchSize)
      .toArray();

    if (expired.length === 0) break;

    const ids = expired.map((doc) => doc._id).filter(Boolean);
    const res = await collection.updateMany(
      { _id: { $in: ids }, revoked: false },
      { $set: { revoked: true, updatedAt: now } }
    );
    updatedCount += res.modifiedCount;

    for (const share of expired) {
      if (share.conversationId) {
        try {
          await publisher.publishLocationLiveStopped({
            shareId: String(share._id),
            conversationId: share.conversationId,
            ownerId: share.ownerId,
            revokedAt: now.toISOString(),
          });
        } catch {
          // Best effort event notification
        }
      }
    }

    if (expired.length < batchSize) break;
  }

  return { updatedCount };
}

export function startLocationCleanupScheduler(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    cleanupExpiredLiveShares().catch((err) => {
      console.error('[LocationCleanup] Background cleanup error:', err);
    });
  }, CLEANUP_INTERVAL_MS);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
}

export function stopLocationCleanupScheduler(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
