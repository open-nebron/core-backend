import type { FastifyReply, FastifyRequest } from 'fastify';
import { getRedisClient } from '../db/redis.js';
import { RateLimitError } from '../utils/errors.js';

export interface RateLimitOptions {
  limit: number;
  windowSeconds: number;
  keyPrefix: string;
  keyGenerator?: (request: FastifyRequest) => string;
}

function formatWindowLabel(windowSeconds: number): string {
  if (windowSeconds === 60) return 'per minute';
  if (windowSeconds === 3600) return 'per hour';
  if (windowSeconds === 86400) return 'per day';
  return `every ${windowSeconds}s`;
}

function formatRetryDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function createRedisRateLimiter(options: RateLimitOptions) {
  const { limit, windowSeconds, keyPrefix, keyGenerator } = options;

  return async function rateLimitHook(request: FastifyRequest, reply: FastifyReply) {
    const redis = getRedisClient();
    const identifier = keyGenerator
      ? keyGenerator(request)
      : request.ip || (request.headers['x-forwarded-for'] as string) || 'unknown';

    const nowSeconds = Math.floor(Date.now() / 1000);
    const currentWindow = Math.floor(nowSeconds / windowSeconds);
    const windowResetEpoch = (currentWindow + 1) * windowSeconds;
    const retryAfterSeconds = Math.max(1, windowResetEpoch - nowSeconds);
    const redisKey = `${keyPrefix}:${identifier}:${currentWindow}`;

    try {
      const pipeline = redis.pipeline();
      pipeline.incr(redisKey);
      pipeline.expire(redisKey, windowSeconds * 2); // safety buffer for key expiry
      const results = await pipeline.exec();

      const count = (results?.[0]?.[1] as number) || 1;
      const remaining = Math.max(0, limit - count);

      reply.header('X-RateLimit-Limit', limit);
      reply.header('X-RateLimit-Remaining', remaining);
      reply.header('X-RateLimit-Reset', windowResetEpoch);

      if (count > limit) {
        reply.header('Retry-After', retryAfterSeconds);
        throw new RateLimitError(
          `Rate limit exceeded. Maximum ${limit} requests ${formatWindowLabel(windowSeconds)}. Try again in ${formatRetryDuration(retryAfterSeconds)}.`
        );
      }
    } catch (err) {
      if (err instanceof RateLimitError) {
        throw err;
      }
      // If Redis has a transient failure, log warning and allow request to prevent downtime
      request.log.warn({ err }, 'Rate limiter Redis error, failing open');
    }
  };
}

/**
 * Refunds one hit from a fixed-window rate-limit counter (e.g. when a request
 * fails validation or concurrency checks before creating a resource).
 */
export async function decrementRedisRateLimit(
  options: Pick<RateLimitOptions, 'windowSeconds' | 'keyPrefix' | 'keyGenerator'>,
  request: FastifyRequest
): Promise<void> {
  try {
    const redis = getRedisClient();
    const identifier = options.keyGenerator
      ? options.keyGenerator(request)
      : request.ip || (request.headers['x-forwarded-for'] as string) || 'unknown';

    const currentWindow = Math.floor(Date.now() / 1000 / options.windowSeconds);
    const redisKey = `${options.keyPrefix}:${identifier}:${currentWindow}`;
    const nextVal = await redis.decr(redisKey);
    if (nextVal <= 0) {
      await redis.del(redisKey);
    }
  } catch {
    // Non-fatal
  }
}

// 20 requests/min per IP for public username check
export const checkUsernameRateLimiter = createRedisRateLimiter({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:username_check',
  keyGenerator: (req) => req.ip || (req.headers['x-forwarded-for'] as string) || 'unknown',
});

// User-keyed rate limiters
const userKeyGen = (req: FastifyRequest) => req.user?.userId || req.ip || 'anonymous';

export const uploadUrlRateLimiter = createRedisRateLimiter({
  limit: 5,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:upload_url',
  keyGenerator: userKeyGen,
});

export const confirmUploadRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:confirm_upload',
  keyGenerator: userKeyGen,
});

export const patchMeRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:patch_me',
  keyGenerator: userKeyGen,
});

export const deleteMediaRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:delete_media',
  keyGenerator: userKeyGen,
});

// Relationship rate limiters
export const blockRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:rel_block',
  keyGenerator: userKeyGen,
});

export const muteRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:rel_mute',
  keyGenerator: userKeyGen,
});

export const getRelationshipRateLimiter = createRedisRateLimiter({
  limit: 300,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:rel_get',
  keyGenerator: userKeyGen,
});

export const getBlockedRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:rel_blocked',
  keyGenerator: userKeyGen,
});

export const checkRelationshipsRateLimiter = createRedisRateLimiter({
  limit: 600,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:rel_check',
  keyGenerator: (req) =>
    (req.headers['x-internal-token'] as string) || req.ip || 'internal',
});

// User search & public profile rate limiters
export const userSearchRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:user_search',
  keyGenerator: userKeyGen,
});

export const userGetRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:user_get',
  keyGenerator: userKeyGen,
});

export const createPostRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:posts_create',
  keyGenerator: userKeyGen,
});

export const feedRateLimiter = createRedisRateLimiter({
  limit: 100,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:feed',
  keyGenerator: userKeyGen,
});

export const createCommentRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:comments_create',
  keyGenerator: userKeyGen,
});

export const storyUploadUrlRateLimiter = createRedisRateLimiter({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:story_upload_url',
  keyGenerator: userKeyGen,
});

export const createStoryRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:stories_create',
  keyGenerator: userKeyGen,
});

export const reelUploadUrlRateLimiter = createRedisRateLimiter({
  limit: 20,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:reel_upload_url',
  keyGenerator: userKeyGen,
});

export const createReelRateLimiter = createRedisRateLimiter({
  limit: 10,
  windowSeconds: 3600,
  keyPrefix: 'ratelimit:reels_create',
  keyGenerator: userKeyGen,
});

export const shareRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:share',
  keyGenerator: userKeyGen,
});

export const analyticsBeaconRateLimiter = createRedisRateLimiter({
  limit: 300,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:analytics_beacon',
  keyGenerator: userKeyGen,
});

export const commentReactionWriteRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:comment_reaction_write',
  keyGenerator: userKeyGen,
});

export const commentReactionReadRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:comment_reaction_read',
  keyGenerator: (req) => req.user?.userId || req.ip || 'anonymous',
});

export const analyticsDepthRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:analytics_depth',
  keyGenerator: userKeyGen,
});

function createInsightsRateLimiter(endpointSlug: string) {
  return createRedisRateLimiter({
    limit: 60,
    windowSeconds: 60,
    keyPrefix: `ratelimit:analytics_${endpointSlug}`,
    keyGenerator: userKeyGen,
  });
}

export const analyticsCurveRateLimiter = createInsightsRateLimiter('curve');
export const analyticsTrafficRateLimiter = createInsightsRateLimiter('traffic');
export const analyticsCompareRateLimiter = createInsightsRateLimiter('compare');
export const analyticsHashtagsRateLimiter = createInsightsRateLimiter('hashtags');
export const analyticsSpeedRateLimiter = createInsightsRateLimiter('speed');
export const analyticsDecayRateLimiter = createInsightsRateLimiter('decay');
export const analyticsBestTimeRateLimiter = createInsightsRateLimiter('best_time');
export const analyticsAudienceActivityRateLimiter = createInsightsRateLimiter('audience_activity');
export const analyticsAudienceGrowthRateLimiter = createInsightsRateLimiter('audience_growth');
export const analyticsAudienceSourcesRateLimiter = createInsightsRateLimiter('audience_sources');
export const analyticsCrossCompareRateLimiter = createInsightsRateLimiter('cross_compare');
export const adminAnalyticsRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:admin_analytics',
  keyGenerator: userKeyGen,
});

export const analyticsExportCsvRateLimiter = createRedisRateLimiter({
  limit: 5,
  windowSeconds: 86400,
  keyPrefix: 'ratelimit:analytics_export_csv',
  keyGenerator: userKeyGen,
});

export const analyticsExportPdfRateLimiter = createRedisRateLimiter({
  limit: 3,
  windowSeconds: 86400,
  keyPrefix: 'ratelimit:analytics_export_pdf',
  keyGenerator: userKeyGen,
});

export const adminBulkExportRateLimiter = createRedisRateLimiter({
  limit: 2,
  windowSeconds: 86400,
  keyPrefix: 'ratelimit:admin_bulk_export',
  keyGenerator: userKeyGen,
});

export const analyticsPrintTokenRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:analytics_print_token',
  keyGenerator: userKeyGen,
});

export const publicHashtagReadRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:hashtag_public_read',
  keyGenerator: (req) => req.ip || (req.headers['x-forwarded-for'] as string) || 'unknown',
});

export const internalResolveUsernamesRateLimiter = createRedisRateLimiter({
  limit: 300,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:internal_resolve_usernames',
  keyGenerator: (req) => String(req.headers['x-internal-token'] || req.ip || 'internal'),
});

export const followStatusRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:follow_status',
  keyGenerator: userKeyGen,
});

export const followRequestsListRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:follow_requests_list',
  keyGenerator: userKeyGen,
});

export const userQrRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:user_qr',
  keyGenerator: (req) => req.ip || (req.headers['x-forwarded-for'] as string) || 'unknown',
});

// E2E-1 key server rate limiters
export const keysGetRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:keys_get',
  keyGenerator: userKeyGen,
});

export const keysPublishRateLimiter = createRedisRateLimiter({
  limit: 30,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:keys_publish',
  keyGenerator: userKeyGen,
});

export const keysReplenishRateLimiter = createRedisRateLimiter({
  limit: 60,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:keys_replenish',
  keyGenerator: userKeyGen,
});

export const keysConsumeRateLimiter = createRedisRateLimiter({
  limit: 120,
  windowSeconds: 60,
  keyPrefix: 'ratelimit:keys_consume',
  keyGenerator: userKeyGen,
});
