import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { requireAdmin } from '../../auth/hook.js';
import {
  adminAnalyticsRateLimiter,
  adminBulkExportRateLimiter,
} from '../../plugins/rate-limit.js';
import {
  adminAnalyticsGrowthQuerySchema,
  adminAnalyticsOverviewQuerySchema,
  adminAnalyticsPeriodSchema,
  adminBulkExportBodySchema,
} from './admin-analytics.schema.js';
import { defaultAdminAnalyticsService } from './admin-analytics.service.js';

/**
 * Registers platform-wide admin analytics endpoints under `/admin/analytics/*`.
 * All routes enforce `requireAdmin` and Redis rate limiting.
 */
export const adminAnalyticsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  const preHandler = [requireAdmin, adminAnalyticsRateLimiter];

  app.get('/admin/analytics/overview', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to, compare } = adminAnalyticsOverviewQuerySchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getOverview({ period, from, to }, { compare });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/users', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getUsersAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/content', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getContentAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/chat', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getChatAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/moderation', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getModerationAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/features', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getFeaturesAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/growth', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsGrowthQuerySchema.parse(request.query);
    const data = await defaultAdminAnalyticsService.getGrowthAnalytics({ period, from, to });
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/live', { preHandler }, async (_request: FastifyRequest, reply: FastifyReply) => {
    const data = await defaultAdminAnalyticsService.getLiveAnalytics();
    return reply.status(200).send(data);
  });

  app.get('/admin/analytics/export/csv', { preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { period, from, to } = adminAnalyticsPeriodSchema.parse(request.query);
    const { csv, filename } = await defaultAdminAnalyticsService.exportPlatformCsv({
      period,
      from,
      to,
    });
    return reply
      .status(200)
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(csv);
  });

  app.post(
    '/admin/analytics/export/bulk',
    { preHandler: [requireAdmin, adminBulkExportRateLimiter] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = adminBulkExportBodySchema.parse(request.body);
      const { csv, filename } = await defaultAdminAnalyticsService.bulkExport(body);
      return reply
        .status(200)
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .send(csv);
    }
  );
};
