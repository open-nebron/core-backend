import { getRedisClient } from '../db/redis.js';

export interface CorePlatformConfig {
  uploads: { uploadsEnabled: boolean };
  reels: {
    maxVideoMb: number;
    maxThumbnailMb: number;
    minDurationSeconds: number;
    maxDurationSeconds: number;
    maxCaptionLength: number;
  };
  stories: {
    maxImageMb: number;
    maxVideoMb: number;
    maxDurationSeconds: number;
    ttlHours: number;
  };
  posts: {
    maxImageMb: number;
    maxCaptionLength: number;
  };
  platform: {
    maintenanceMode: boolean;
    maintenanceMessage: string;
    registrationEnabled: boolean;
  };
}

const DEFAULTS: CorePlatformConfig = {
  uploads: { uploadsEnabled: true },
  reels: {
    maxVideoMb: 50,
    maxThumbnailMb: 5,
    minDurationSeconds: 5,
    maxDurationSeconds: 120,
    maxCaptionLength: 300,
  },
  stories: {
    maxImageMb: 10,
    maxVideoMb: 50,
    maxDurationSeconds: 15,
    ttlHours: 24,
  },
  posts: {
    maxImageMb: 10,
    maxCaptionLength: 2000,
  },
  platform: {
    maintenanceMode: false,
    maintenanceMessage: '',
    registrationEnabled: true,
  },
};

let cache: { expiresAt: number; value: CorePlatformConfig } | null = null;

export async function getCorePlatformConfig(): Promise<CorePlatformConfig> {
  const now = Date.now();
  if (cache && now < cache.expiresAt) return cache.value;

  let value = DEFAULTS;
  try {
    const redis = getRedisClient();
    const raw = await redis.get('platform:config');
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CorePlatformConfig>;
      value = {
        uploads: { ...DEFAULTS.uploads, ...(parsed.uploads || {}) },
        reels: { ...DEFAULTS.reels, ...(parsed.reels || {}) },
        stories: { ...DEFAULTS.stories, ...(parsed.stories || {}) },
        posts: { ...DEFAULTS.posts, ...(parsed.posts || {}) },
        platform: { ...DEFAULTS.platform, ...(parsed.platform || {}) },
      };
    }
  } catch {
    // Fail open to defaults
  }
  cache = { expiresAt: now + 10_000, value };
  return value;
}
