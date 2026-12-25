import { z } from 'zod';
import { env } from '../../config/env.js';
import { sanitizePostBody } from '../social/validate.js';
import { isValidUserId } from '../relationships/validate.js';

export const reelIdParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid reel ID format'),
});

export const reelUserIdParamSchema = z.object({
  userId: z.string().refine((val) => isValidUserId(val), {
    message: 'Invalid user ID format',
  }),
});

export const reelUploadUrlSchema = z.object({
  contentType: z.enum(['video/mp4']),
  contentLength: z
    .number()
    .int()
    .min(1, 'File must not be empty')
    .max(1024 * 1024 * 1024, 'Reel video exceeds hard upper limit of 1 GB'),
});

export const reelThumbnailUploadUrlSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  contentLength: z
    .number()
    .int()
    .min(1, 'File must not be empty')
    .max(50 * 1024 * 1024, 'Thumbnail exceeds hard upper limit of 50 MB'),
});

export const reelConfirmSchema = z.object({
  videoKey: z.string().min(1, 'videoKey is required'),
  thumbnailKey: z.string().min(1).nullable().optional(),
  caption: z
    .string()
    .transform((val) => sanitizePostBody(val))
    .refine((val) => val.length <= 2200, {
      message: 'Caption exceeds hard upper limit of 2200 characters',
    })
    .nullable()
    .optional(),
  duration: z
    .number()
    .finite('Duration must be a valid number')
    .min(1, 'Reel duration must be at least 1 second')
    .max(600, 'Reel duration cannot exceed 600 seconds'),
});

export const reelsFeedQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(20).default(10),
});

export const reelLikesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(30),
  before: z.string().datetime().optional(),
});

export const reelCommentsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  before: z.string().datetime().optional(),
  sort: z.enum(['top', 'new']).default('top'),
});

export type ReelConfirmInput = z.infer<typeof reelConfirmSchema>;
