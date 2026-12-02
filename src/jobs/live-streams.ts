import { env } from '../config/env.js';
import { getLiveStreamsCollection } from '../db/mongo.js';
import { getRedisClient } from '../db/redis.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../modules/events/publisher.js';
import {
  defaultLiveStreamingService,
  LIVE_HOST_GRACE_SECONDS,
  liveHostGraceKey,
  liveViewersKey,
  LiveStreamingService,
} from '../modules/live/live.service.js';

const VIEWER_SYNC_INTERVAL_MS = 5000;
const LIMIT_CHECK_INTERVAL_MS = 30000;

let viewerSyncTimer: NodeJS.Timeout | null = null;
let limitCheckTimer: NodeJS.Timeout | null = null;

/**
 * Syncs Redis ZSET live viewer counts to MongoDB and broadcasts `core.live.viewer_count` events.
 */
export async function syncLiveViewerCounts(
  publisher: RedisStreamsEventPublisher = defaultEventPublisher
): Promise<number> {
  const liveStreams = await getLiveStreamsCollection().find({ status: 'live' }).toArray();
  if (liveStreams.length === 0) return 0;

  const redis = getRedisClient();
  const at = new Date().toISOString();
  let updated = 0;

  for (const doc of liveStreams) {
    const streamId = String(doc._id);
    const count = await redis.zcard(liveViewersKey(streamId)).catch(() => doc.viewerCount || 0);
    const peak = Math.max(doc.peakViewerCount || 0, count);

    await getLiveStreamsCollection().updateOne(
      { _id: doc._id, status: 'live' },
      {
        $set: {
          viewerCount: count,
          peakViewerCount: peak,
        },
      }
    );

    try {
      await publisher.publishLiveViewerCount({
        streamId,
        count,
        at,
      });
    } catch {
      // Non-blocking broadcast
    }

    updated++;
  }

  return updated;
}

/**
 * Enforces 8-hour max duration cap and ends streams whose host failed to reconnect within 60s.
 */
export async function enforceLiveStreamLimits(
  service: LiveStreamingService = defaultLiveStreamingService
): Promise<{ maxDurationEnded: number; disconnectEnded: number }> {
  const maxDurationMs = env.DECISION_LIVE_STREAM_MAX_DURATION_HOURS * 60 * 60 * 1000;
  const nowMs = Date.now();
  const liveStreams = await getLiveStreamsCollection().find({ status: 'live' }).toArray();
  const redis = getRedisClient();

  let maxDurationEnded = 0;
  let disconnectEnded = 0;

  for (const doc of liveStreams) {
    const streamId = String(doc._id);
    const startedMs = doc.startedAt ? new Date(doc.startedAt).getTime() : null;

    if (startedMs !== null && nowMs - startedMs >= maxDurationMs) {
      await service.endStream(null, streamId, 'max_duration', true);
      maxDurationEnded++;
      continue;
    }

    const graceTs = await redis.get(liveHostGraceKey(streamId)).catch(() => null);
    if (graceTs) {
      const disconnectedAtMs = Number(graceTs);
      if (
        !Number.isNaN(disconnectedAtMs) &&
        nowMs - disconnectedAtMs >= LIVE_HOST_GRACE_SECONDS * 1000
      ) {
        await service.endStream(null, streamId, 'livekit_closed', true);
        disconnectEnded++;
      }
    }
  }

  return { maxDurationEnded, disconnectEnded };
}

export function startLiveStreamsScheduler(): void {
  if (!viewerSyncTimer) {
    viewerSyncTimer = setInterval(() => {
      syncLiveViewerCounts().catch((err) => {
        console.warn('[LiveStreamsJob] viewer sync failed:', err);
      });
    }, VIEWER_SYNC_INTERVAL_MS);
    viewerSyncTimer.unref?.();
  }

  if (!limitCheckTimer) {
    limitCheckTimer = setInterval(() => {
      enforceLiveStreamLimits().catch((err) => {
        console.warn('[LiveStreamsJob] limit check failed:', err);
      });
    }, LIMIT_CHECK_INTERVAL_MS);
    limitCheckTimer.unref?.();
  }
}

export function stopLiveStreamsScheduler(): void {
  if (viewerSyncTimer) {
    clearInterval(viewerSyncTimer);
    viewerSyncTimer = null;
  }
  if (limitCheckTimer) {
    clearInterval(limitCheckTimer);
    limitCheckTimer = null;
  }
}
