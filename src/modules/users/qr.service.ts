import QRCode from 'qrcode';
import { getWebPublicUrl } from '../../config/env.js';
import { getProfilesCollection } from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { NotFoundError } from '../../utils/errors.js';

export const QR_ALLOWED_SIZES = [256, 512] as const;
export type QrSize = (typeof QR_ALLOWED_SIZES)[number];
export const QR_CACHE_TTL_SECONDS = 86400; // 24h

export function getQrCacheKey(userId: string, size: QrSize): string {
  return `qr:${userId}:${size}`;
}

export function buildProfileQrUrl(
  userId: string,
  username: string,
  isPrivate: boolean
): string {
  const baseUrl = getWebPublicUrl();
  if (isPrivate) {
    return `${baseUrl}/u/${encodeURIComponent(userId)}`;
  }
  return `${baseUrl}/${encodeURIComponent(username)}`;
}

/**
 * Generates (and caches in Redis for 24h) a PNG QR code pointing to a user's profile.
 */
export async function getUserQrPng(userId: string, size: QrSize = 256): Promise<Buffer> {
  const trimmedUserId = userId.trim();
  const cacheKey = getQrCacheKey(trimmedUserId, size);

  try {
    const cached = await getRedisClient().get(cacheKey);
    if (cached) {
      return Buffer.from(cached, 'base64');
    }
  } catch {
    // Fail open if Redis cache is temporarily unavailable
  }

  const profile = await getProfilesCollection().findOne(
    { userId: trimmedUserId },
    { projection: { userId: 1, username: 1, isPrivate: 1 } }
  );

  if (!profile) {
    throw new NotFoundError('User not found', 'user_not_found');
  }

  const targetUrl = buildProfileQrUrl(
    profile.userId,
    profile.username,
    Boolean(profile.isPrivate)
  );

  const pngBuffer = await QRCode.toBuffer(targetUrl, {
    type: 'png',
    width: size,
    margin: 2,
    errorCorrectionLevel: 'H',
  });

  try {
    await getRedisClient().set(
      cacheKey,
      pngBuffer.toString('base64'),
      'EX',
      QR_CACHE_TTL_SECONDS
    );
  } catch {
    // Fail open on Redis write error
  }

  return pngBuffer;
}

/**
 * Best-effort invalidation of cached profile QR images when username or privacy changes.
 */
export async function invalidateUserQrCache(userId: string): Promise<void> {
  try {
    const keys = QR_ALLOWED_SIZES.map((s) => getQrCacheKey(userId, s));
    await getRedisClient().del(...keys);
  } catch {
    // Ignore Redis invalidation errors
  }
}
