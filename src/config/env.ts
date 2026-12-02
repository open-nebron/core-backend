import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z
  .object({
    PORT: z.coerce.number().default(4002),
    MONGO_URL: z.string().default('mongodb://localhost:27017/nebron_core'),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    AUTH_JWKS_URL: z.string().url().default('http://auth:4001/.well-known/jwks.json'),
    EVENTS_STREAM: z.string().default('nebron.events'),
    EVENTS_GROUP: z.string().default('core-api'),
    ALLOWED_ORIGINS: z.string().default('http://localhost:3000,http://localhost:8081'),
    WEB_PUBLIC_URL: z.string().optional(),
    PUBLIC_WEB_URL: z.string().optional(),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z.string().default('info'),

    // Cloudflare R2 / S3 Storage
    R2_ACCOUNT_ID: z.string().optional(),
    R2_ENDPOINT: z.string().default('http://localhost:9000'),
    R2_CLIENT_ENDPOINT: z.string().optional(),
    R2_ACCESS_KEY_ID: z.string().default('minioadmin'),
    R2_SECRET_ACCESS_KEY: z.string().default('minioadmin'),
    R2_BUCKET: z.string().default('nebron-media'),
    R2_PUBLIC_BASE_URL: z.string().default('https://media.nebron.com'),
    MAX_AVATAR_BYTES: z.coerce.number().default(5242880), // 5 MB
    MAX_BANNER_BYTES: z.coerce.number().default(10485760), // 10 MB
    MAX_POST_IMAGE_BYTES: z.coerce.number().default(10485760), // 10 MB
    MAX_STORY_IMAGE_BYTES: z.coerce.number().default(10485760), // 10 MB
    MAX_STORY_VIDEO_BYTES: z.coerce.number().default(52428800), // 50 MB
    MAX_REEL_VIDEO_BYTES: z.coerce.number().default(52428800), // 50 MB
    MAX_REEL_THUMBNAIL_BYTES: z.coerce.number().default(5242880), // 5 MB
    MAX_STICKER_BYTES: z.coerce.number().default(1048576), // 1 MB

    // Preferences & Localization
    SUPPORTED_LANGUAGES: z.string().default('en,hi,ta,te,ml,kn,bn,mr,gu,pa,ur'),
    DEFAULT_LANGUAGE: z.string().default('en'),

    // Internal operations token (cron / orphan cleanup)
    INTERNAL_TOKEN: z.string().default('dev-internal-token'),

    // Cross-service URLs
    AUTH_SERVICE_URL: z.string().default('http://localhost:4001'),
    CHAT_SERVICE_URL: z.string().default('http://localhost:4003'),
    VOICE_SERVICE_URL: z.string().default('http://localhost:4004'),
    SPACES_SERVICE_URL: z.string().default('http://localhost:4005'),

    // Meilisearch
    MEILI_HOST: z.string().default('http://localhost:7700'),
    MEILI_MASTER_KEY: z.string().default('masterKeyChangeMeInProd123'),

    // Decisions & Notifications
    DECISION_REPORTS_NOTIFY: z.enum(['email', 'dashboard']).default('email'),
    DECISION_COMMENT_THREADING: z.enum(['two-level', 'infinite']).default('two-level'),
    DECISION_ANALYTICS_RETENTION: z.enum(['90d-raw', 'forever']).default('90d-raw'),
    DECISION_HASHTAG_FOLLOW_CAP: z.coerce.number().int().min(1).default(100),
    DECISION_BANNED_TAG_HANDLING: z.enum(['queue', 'drop']).default('queue'),
    DECISION_TRANSLATION_PROVIDER: z.enum(['openai', 'deepl']).default('openai'),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_TRANSLATION_MODEL: z.string().default('gpt-4o-mini'),
    DEEPL_API_KEY: z.string().optional(),
    ADMIN_NOTIFICATION_EMAIL: z.string().default('admin@nebron.com'),
    RESEND_API_KEY: z.string().optional(),
    SERVER_HASH_SALT: z.string().default('dev-contact-hash-salt-change-me'),
    CONTACT_INVITE_ENC_KEY: z.string().optional(),
    DECISION_MAP_PROVIDER: z.enum(['mapbox', 'leaflet-osm', 'google-maps']).default('mapbox'),
    MAPBOX_ACCESS_TOKEN: z.string().optional(),

    // V6-6: Live Streaming (LiveKit + Ingress)
    LIVEKIT_HTTP_URL: z.string().default('http://localhost:7880'),
    LIVEKIT_PUBLIC_URL: z.string().default('ws://localhost:7880'),
    LIVEKIT_API_KEY: z.string().default('devkey'),
    LIVEKIT_API_SECRET: z.string().default('secret'),
    LIVEKIT_RTMP_PUBLIC_URL: z.string().default('rtmp://localhost:1935/live'),
    LIVEKIT_WHIP_PUBLIC_URL: z.string().default('http://localhost:8085/w'),
    DECISION_LIVE_STREAMING_INFRA: z
      .enum(['livekit-ingress', 'cloudflare-stream-live', 'mux-live'])
      .default('livekit-ingress'),
    DECISION_LIVE_STREAM_MAX_DURATION_HOURS: z.coerce.number().int().min(1).max(24).default(8),
    DECISION_LIVE_STREAM_MAX_VIEWERS: z.coerce.number().int().min(1).default(10000),
  })
  .refine(
    (data) => {
      if (data.NODE_ENV === 'production') {
        return (
          !!data.R2_ACCOUNT_ID &&
          !!data.R2_ACCESS_KEY_ID &&
          !!data.R2_SECRET_ACCESS_KEY &&
          !!data.R2_ENDPOINT &&
          !!data.R2_BUCKET &&
          !!data.R2_PUBLIC_BASE_URL &&
          !!data.INTERNAL_TOKEN
        );
      }
      return true;
    },
    {
      message: 'All R2 credentials and INTERNAL_TOKEN are required in production mode',
    }
  );

export type EnvConfig = z.infer<typeof envSchema>;

let parsedEnv: EnvConfig;

try {
  parsedEnv = envSchema.parse(process.env);
} catch (error) {
  if (error instanceof z.ZodError) {
    console.error('[Config] Invalid environment variables:', JSON.stringify(error.format(), null, 2));
  } else {
    console.error('[Config] Failed to parse environment variables:', error);
  }
  process.exit(1);
}

export const env = parsedEnv;

export function getAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function getWebPublicUrl(): string {
  const candidate =
    env.WEB_PUBLIC_URL ||
    env.PUBLIC_WEB_URL ||
    getAllowedOrigins().find((origin) => origin !== '*' && /^https?:\/\//i.test(origin)) ||
    'http://localhost:3000';
  return candidate.replace(/\/+$/, '');
}

export function getSupportedLanguages(): string[] {
  return env.SUPPORTED_LANGUAGES.split(',')
    .map((lang) => lang.trim().toLowerCase())
    .filter(Boolean);
}
