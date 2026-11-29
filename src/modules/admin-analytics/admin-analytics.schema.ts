import { z } from 'zod';

export const adminAnalyticsPeriodSchema = z.object({
  period: z.enum(['7d', '30d', '90d']).default('30d'),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
});

export const adminAnalyticsOverviewQuerySchema = z.object({
  period: z.enum(['7d', '30d', '90d']).default('30d'),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  compare: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
});

export const adminAnalyticsGrowthQuerySchema = z.object({
  period: z.enum(['7d', '30d', '90d']).default('90d'),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
});

export const adminBulkExportBodySchema = z.object({
  type: z.enum(['users', 'content', 'moderation']),
  period: z.enum(['7d', '30d', '90d']).default('30d'),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  format: z.enum(['csv']).default('csv'),
});
