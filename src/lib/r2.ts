import crypto from 'node:crypto';
import {
  S3Client,
  CopyObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type HeadObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { createPresignedPost, type PresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';

export type MediaKind = 'avatar' | 'banner' | 'post' | 'story' | 'reel';

export const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AcceptedImageType = (typeof ACCEPTED_IMAGE_TYPES)[number];

export const ACCEPTED_VIDEO_TYPES = ['video/mp4'] as const;
export type AcceptedVideoType = (typeof ACCEPTED_VIDEO_TYPES)[number];

export const ACCEPTED_STORY_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'] as const;
export type AcceptedStoryMediaType = (typeof ACCEPTED_STORY_MEDIA_TYPES)[number];

const MIME_TO_EXTENSION: Record<AcceptedStoryMediaType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
};

let s3ClientInstance: S3Client | null = null;

export function getS3Client(): S3Client {
  if (s3ClientInstance) {
    return s3ClientInstance;
  }

  const isProd = env.NODE_ENV === 'production';

  s3ClientInstance = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
    // MinIO requires path style; Cloudflare R2 uses virtual-hosted style
    forcePathStyle: !env.R2_ENDPOINT.includes('cloudflarestorage.com'),
  });

  return s3ClientInstance;
}

export function generateObjectKey(userId: string, kind: MediaKind, contentType: AcceptedStoryMediaType): string {
  const ext = MIME_TO_EXTENSION[contentType] || 'jpg';
  const uuid = crypto.randomUUID();
  if (kind === 'post') {
    return `posts/${userId}/${uuid}.${ext}`;
  }
  if (kind === 'story') {
    return `stories/${userId}/${uuid}.${ext}`;
  }
  if (kind === 'reel') {
    return `reels/${userId}/${uuid}.${ext}`;
  }
  return `users/${userId}/${kind}/${uuid}.${ext}`;
}

export function isValidUserKey(userId: string, kind: MediaKind, objectKey: string): boolean {
  if (kind === 'post') {
    return objectKey.startsWith(`posts/${userId}/`);
  }
  if (kind === 'story') {
    return objectKey.startsWith(`stories/${userId}/`);
  }
  if (kind === 'reel') {
    return objectKey.startsWith(`reels/${userId}/`);
  }
  const expectedPrefix = `users/${userId}/${kind}/`;
  return objectKey.startsWith(expectedPrefix);
}

export interface PresignedUploadSlot {
  uploadUrl: string;
  fields: Record<string, string>;
  objectKey: string;
  expiresAt: string;
  maxBytes: number;
}

/**
 * Creates an S3 presigned POST upload slot with strict policy limits
 */
export async function createPresignedUpload(
  userId: string,
  kind: MediaKind,
  contentType: AcceptedStoryMediaType,
  contentLength: number,
  overrideMaxBytes?: number
): Promise<PresignedUploadSlot> {
  const s3 = getS3Client();
  const maxBytes =
    overrideMaxBytes && overrideMaxBytes > 0
      ? overrideMaxBytes
      : kind === 'avatar'
      ? env.MAX_AVATAR_BYTES
      : kind === 'banner'
      ? env.MAX_BANNER_BYTES
      : kind === 'story'
      ? contentType === 'video/mp4'
        ? env.MAX_STORY_VIDEO_BYTES
        : env.MAX_STORY_IMAGE_BYTES
      : kind === 'reel'
      ? contentType === 'video/mp4'
        ? env.MAX_REEL_VIDEO_BYTES
        : env.MAX_REEL_THUMBNAIL_BYTES
      : env.MAX_POST_IMAGE_BYTES;

  const objectKey = generateObjectKey(userId, kind, contentType);
  const expiresInSeconds = 300; // 5 minutes

  const presignedPost: PresignedPost = await createPresignedPost(s3, {
    Bucket: env.R2_BUCKET,
    Key: objectKey,
    Conditions: [
      ['content-length-range', 1, maxBytes],
      ['eq', '$Content-Type', contentType],
      ['eq', '$key', objectKey],
      ['eq', '$success_action_status', '204'],
    ],
    Fields: {
      'Content-Type': contentType,
      key: objectKey,
      success_action_status: '204',
    },
    Expires: expiresInSeconds,
  });

  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();

  let uploadUrl = presignedPost.url;
  if (env.R2_CLIENT_ENDPOINT) {
    uploadUrl = uploadUrl.replace(env.R2_ENDPOINT, env.R2_CLIENT_ENDPOINT);
  } else if (uploadUrl.includes('://minio:')) {
    uploadUrl = uploadUrl.replace('://minio:', '://localhost:');
  }

  return {
    uploadUrl,
    fields: presignedPost.fields,
    objectKey,
    expiresAt,
    maxBytes,
  };
}

export interface ObjectMetadata {
  contentLength: number;
  contentType: string;
  lastModified?: Date;
}

/**
 * Checks if object exists in R2/S3 storage and returns its metadata
 */
export async function headObject(objectKey: string): Promise<ObjectMetadata | null> {
  const s3 = getS3Client();
  try {
    const res: HeadObjectCommandOutput = await s3.send(
      new HeadObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: objectKey,
      })
    );

    return {
      contentLength: res.ContentLength ?? 0,
      contentType: res.ContentType ?? 'application/octet-stream',
      lastModified: res.LastModified,
    };
  } catch (err: any) {
    if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

/**
 * Deletes object from R2/S3 storage (best effort)
 */
export async function deleteObject(objectKey: string): Promise<void> {
  const s3 = getS3Client();
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: objectKey,
      })
    );
  } catch (err: any) {
    console.warn(`[R2] Warning: failed to delete object '${objectKey}':`, err.message);
  }
}

export async function copyObject(sourceKey: string, destinationKey: string): Promise<void> {
  const s3 = getS3Client();
  const safeSource = encodeURIComponent(sourceKey).replace(/%2F/g, '/');
  await s3.send(
    new CopyObjectCommand({
      Bucket: env.R2_BUCKET,
      CopySource: `${env.R2_BUCKET}/${safeSource}`,
      Key: destinationKey,
    })
  );
}

/**
 * Computes public CDN URL from R2 object key
 */
export function computePublicUrl(objectKey: string | null | undefined, updatedAt?: Date): string | null {
  if (!objectKey) {
    return null;
  }

  let baseUrl = env.R2_PUBLIC_BASE_URL.replace(/\/+$/, '');
  if (baseUrl.includes('://minio:')) {
    baseUrl = baseUrl.replace('://minio:', '://localhost:');
  }
  const versionParam = updatedAt ? `?v=${updatedAt.getTime()}` : '';
  return `${baseUrl}/${objectKey}${versionParam}`;
}

/**
 * Derives a live public media URL from objectKey when available, falling back to storedUrl.
 */
export function resolveMediaUrl(
  objectKey: string | null | undefined,
  storedUrl?: string | null,
  updatedAt?: Date
): string | null {
  if (objectKey) {
    return computePublicUrl(objectKey, updatedAt);
  }
  return storedUrl ?? null;
}

export interface BotPresignedUploadSlot {
  uploadUrl: string;
  method: 'PUT';
  postUrl: string;
  fields: Record<string, string>;
  fileKey: string;
  filename: string;
  publicUrl: string | null;
  expiresAt: string;
  maxBytes: number;
}

/**
 * Generates a presigned R2/S3 PUT & POST upload slot for bot file attachments.
 */
export async function createBotPresignedUpload(
  botId: string,
  filename: string,
  contentType: string = 'application/octet-stream',
  maxBytes: number = 25 * 1024 * 1024
): Promise<BotPresignedUploadSlot> {
  const s3 = getS3Client();
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'attachment.bin';
  const fileKey = `bots/${botId}/${crypto.randomUUID()}-${safeName}`;
  const expiresInSeconds = 300;

  let uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: fileKey,
      ContentType: contentType,
    }),
    { expiresIn: expiresInSeconds }
  );

  const presignedPost = await createPresignedPost(s3, {
    Bucket: env.R2_BUCKET,
    Key: fileKey,
    Conditions: [
      ['content-length-range', 1, maxBytes],
      ['eq', '$key', fileKey],
    ],
    Fields: { key: fileKey },
    Expires: expiresInSeconds,
  });

  const rewriteEndpoint = (raw: string): string => {
    if (env.R2_CLIENT_ENDPOINT) {
      return raw.replace(env.R2_ENDPOINT, env.R2_CLIENT_ENDPOINT);
    }
    if (raw.includes('://minio:')) {
      return raw.replace('://minio:', '://localhost:');
    }
    return raw;
  };

  uploadUrl = rewriteEndpoint(uploadUrl);
  const postUrl = rewriteEndpoint(presignedPost.url);
  const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();

  return {
    uploadUrl,
    method: 'PUT',
    postUrl,
    fields: presignedPost.fields,
    fileKey,
    filename: safeName,
    publicUrl: computePublicUrl(fileKey),
    expiresAt,
    maxBytes,
  };
}
