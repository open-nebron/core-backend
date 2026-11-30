import { z } from 'zod';

export const VERIFICATION_CATEGORIES = [
  'creator',
  'brand',
  'public_figure',
  'journalist',
  'government',
  'other',
] as const;

export const verificationCategorySchema = z.enum(VERIFICATION_CATEGORIES);

export const requestVerificationSchema = z.object({
  category: verificationCategorySchema,
  reason: z.string().trim().min(100, 'Reason must be at least 100 characters').max(1000, 'Reason cannot exceed 1000 characters'),
  documentUrl: z
    .string()
    .trim()
    .url('documentUrl must be a valid URL')
    .max(2048)
    .optional()
    .nullable(),
});

export const adminListVerificationRequestsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: z.string().trim().optional(),
  category: verificationCategorySchema.optional(),
});

export const rejectVerificationSchema = z.object({
  reason: z.string().trim().min(10, 'Rejection reason must be at least 10 characters').max(500, 'Rejection reason cannot exceed 500 characters'),
});

export const verificationRequestIdParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid verification request ID'),
});

export const unverifyUserParamSchema = z.object({
  userId: z.string().trim().min(1, 'userId is required'),
});
