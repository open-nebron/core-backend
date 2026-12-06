import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { getRedisClient } from '../../src/db/redis.js';
import { jwksService } from '../../src/auth/jwks.js';
import { runScheduledReports } from '../../src/jobs/report-sender.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Analytics Exports, Custom Ranges, Comparison & Scheduled Reports (Stage V4.5-4)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;
  let redis: Redis;

  const creatorId = crypto.randomUUID();
  const viewerId = crypto.randomUUID();
  const adminId = crypto.randomUUID();

  let tokenCreator: string;
  let tokenViewer: string;
  let tokenAdmin: string;

  async function clearRedis() {
    if (!redis) return;
    for (const uid of [creatorId, viewerId, adminId]) {
      const rateKeys = await redis.keys(`ratelimit:*:${uid}:*`);
      const impKeys = await redis.keys(`impression:*:${uid}`);
      const all = [...rateKeys, ...impKeys, `rel:blocked:${uid}`];
      if (all.length > 0) await redis.del(...all);
    }
    const printKeys = await redis.keys('analytics:print_token:*');
    if (printKeys.length > 0) await redis.del(...printKeys);
  }

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_v4_5_4_exports_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;
    redis = getRedisClient();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenCreator = await createMockAccessToken({ sub: creatorId, email: 'creator_v454@nebron.io' });
    tokenViewer = await createMockAccessToken({ sub: viewerId, email: 'viewer_v454@nebron.io' });
    tokenAdmin = await createMockAccessToken({ sub: adminId, email: 'admin_v454@nebron.io' });

    app = await buildApp();
  });

  afterAll(async () => {
    await clearRedis();
    await app?.close();
    await db?.dropDatabase();
    await mongoDb.closeMongo();
    await client?.close();
  });

  beforeEach(async () => {
    await clearRedis();
    for (const col of [
      'profiles',
      'posts',
      'post_likes',
      'comments',
      'comment_reactions',
      'reels',
      'reel_likes',
      'stories',
      'saved_posts',
      'share_events',
      'impressions',
      'content_views',
      'profile_visits',
      'follows',
      'analytics_daily',
      'creator_daily_stats',
      'platform_daily_stats',
      'report_schedules',
      'reports',
      'admin_actions',
      'blocks',
    ]) {
      await db.collection(col).deleteMany({});
    }

    const now = new Date();
    const created120dAgo = new Date(now.getTime() - 120 * 86_400_000);
    await db.collection('profiles').insertMany([
      {
        userId: creatorId,
        username: 'creator_v454',
        name: 'Creator V454',
        isAdmin: false,
        enableCreatorStudio: true,
        followerCount: 15,
        createdAt: created120dAgo,
        updatedAt: now,
      },
      {
        userId: viewerId,
        username: 'viewer_v454',
        name: 'Viewer V454',
        isAdmin: false,
        enableCreatorStudio: true,
        followerCount: 2,
        createdAt: now, // freshly created today (useful for testing accountCreation - 1 day check)
        updatedAt: now,
      },
      {
        userId: adminId,
        username: 'admin_v454',
        name: 'Admin V454',
        isAdmin: true,
        isVerified: true,
        createdAt: created120dAgo,
        updatedAt: now,
      },
    ]);
  });

  async function seedSampleCreatorData() {
    const now = new Date();
    const postId = new ObjectId();
    const reelId = new ObjectId();
    const storyId = new ObjectId();
    const commentId = new ObjectId();

    await db.collection('posts').insertOne({
      _id: postId,
      authorId: creatorId,
      body: 'Export post #analytics',
      hashtags: ['analytics'],
      likeCount: 1,
      commentCount: 1,
      shareCount: 1,
      saveCount: 1,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('reels').insertOne({
      _id: reelId,
      authorId: creatorId,
      caption: 'Export reel',
      videoKey: 'v.mp4',
      videoUrl: 'https://cdn.example.com/v.mp4',
      thumbnailKey: null,
      thumbnailUrl: null,
      duration: 20,
      viewCount: 1,
      likeCount: 0,
      commentCount: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('stories').insertOne({
      _id: storyId,
      authorId: creatorId,
      mediaType: 'video',
      mediaKey: 's.mp4',
      mediaUrl: 'https://cdn.example.com/s.mp4',
      thumbnailKey: null,
      duration: 10,
      caption: 'Export story',
      viewers: [{ userId: viewerId, viewedAt: now }],
      expiresAt: new Date(now.getTime() + 86_400_000),
      createdAt: now,
    });
    await db.collection('impressions').insertMany([
      { contentType: 'post', contentId: postId.toString(), userId: viewerId, source: 'feed', seenAt: now },
      { contentType: 'reel', contentId: reelId.toString(), userId: viewerId, source: 'feed', seenAt: now },
    ]);
    await db.collection('content_views').insertOne({
      userId: viewerId,
      contentType: 'reel',
      contentId: reelId.toString(),
      sessionId: 'sess-1',
      startedAt: now,
      endedAt: now,
      watchedSeconds: 16,
      totalSeconds: 20,
      completed: true,
      source: 'feed',
    });
    await db.collection('post_likes').insertOne({ postId, userId: viewerId, createdAt: now });
    await db.collection('comments').insertOne({
      _id: commentId,
      postId,
      authorId: viewerId,
      body: 'Awesome chart',
      deleted: false,
      createdAt: now,
    });
    await db.collection('comment_reactions').insertOne({
      commentId,
      emoji: 'fire',
      userId: creatorId,
      createdAt: now,
    });

    return { postId: postId.toString(), reelId: reelId.toString(), storyId: storyId.toString() };
  }

  // === CSV Export (3) ===

  it('1. Creator CSV export returns valid headers, populated cells, and blank non-applicable fields', async () => {
    const { postId, reelId } = await seedSampleCreatorData();

    const res = await app.inject({
      method: 'GET',
      url: '/analytics/me/export/csv?period=30d',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment; filename="nebron-analytics-');

    const lines = res.body.trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'Date,Content Type,Content ID,Caption,Impressions,Reach,Views,Unique Views,Likes,Comments,Replies,Reactions,Saves,Shares,Profile Visits,New Follows,Engagement Rate,Avg Watch Seconds,Completion Rate'
    );
    expect(lines.length).toBeGreaterThanOrEqual(4); // header + post + reel + story

    const postRow = lines.find((l) => l.includes(postId))!.split(',');
    expect(postRow[1]).toBe('post');
    expect(postRow[4]).toBe('1'); // Impressions
    expect(postRow[6]).toBe(''); // Views blank for post
    expect(postRow[11]).toBe('1'); // Reactions counted
    expect(postRow[17]).toBe(''); // Avg Watch Seconds blank for post
    expect(postRow[18]).toBe(''); // Completion Rate blank for post

    const reelRow = lines.find((l) => l.includes(reelId))!.split(',');
    expect(reelRow[1]).toBe('reel');
    expect(reelRow[17]).toBe('16'); // Avg Watch Seconds
    expect(reelRow[18]).toBe('1'); // Completion Rate
  });

  it('2. Creator CSV export filters by custom date range and types query param', async () => {
    const today = new Date();
    const tenDaysAgo = new Date(today.getTime() - 10 * 86_400_000);
    const oldPostId = new ObjectId();
    const recentPostId = new ObjectId();
    const recentReelId = new ObjectId();

    await db.collection('posts').insertMany([
      { _id: oldPostId, authorId: creatorId, body: 'Old post', likeCount: 0, commentCount: 0, deleted: false, createdAt: tenDaysAgo, updatedAt: tenDaysAgo },
      { _id: recentPostId, authorId: creatorId, body: 'Recent post', likeCount: 0, commentCount: 0, deleted: false, createdAt: today, updatedAt: today },
    ]);
    await db.collection('reels').insertOne({
      _id: recentReelId,
      authorId: creatorId,
      caption: 'Excluded reel',
      videoKey: 'v.mp4',
      videoUrl: 'https://cdn.example.com/v.mp4',
      thumbnailKey: null,
      thumbnailUrl: null,
      duration: 10,
      viewCount: 0,
      likeCount: 0,
      commentCount: 0,
      deleted: false,
      createdAt: today,
      updatedAt: today,
    });

    const todayKey = today.toISOString().slice(0, 10);
    const res = await app.inject({
      method: 'GET',
      url: `/analytics/me/export/csv?from=${todayKey}&to=${todayKey}&types=posts`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(recentPostId.toString());
    expect(res.body).not.toContain(oldPostId.toString());
    expect(res.body).not.toContain(recentReelId.toString());
  });

  it('3. Creator CSV export enforces 5/day rate limit', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/analytics/me/export/csv?period=7d',
        headers: { authorization: `Bearer ${tokenCreator}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: 'GET',
      url: '/analytics/me/export/csv?period=7d',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(limited.statusCode).toBe(429);
  });

  // === PDF Export & Print Token (3) ===

  it('4. Creator PDF export returns valid non-empty 4-page %PDF-1.4 buffer', async () => {
    await seedSampleCreatorData();

    const res = await app.inject({
      method: 'GET',
      url: '/analytics/me/export/pdf?period=30d',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('.pdf');
    expect(res.rawPayload.length).toBeGreaterThan(800);
    const headerStr = res.rawPayload.slice(0, 8).toString('utf8');
    expect(headerStr.startsWith('%PDF-1.4')).toBe(true);
    expect(res.rawPayload.toString('utf8')).toContain('/Count 4');
    expect(res.rawPayload.toString('utf8').trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('5. Creator PDF export enforces 3/day rate limit', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/analytics/me/export/pdf?period=30d',
        headers: { authorization: `Bearer ${tokenCreator}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: 'GET',
      url: '/analytics/me/export/pdf?period=30d',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(limited.statusCode).toBe(429);
  });

  it('6. Print token issuance & /analytics/verify-token renders snapshot once and rejects invalid token', async () => {
    await seedSampleCreatorData();

    const issueRes = await app.inject({
      method: 'POST',
      url: '/analytics/me/export/print-token',
      headers: { authorization: `Bearer ${tokenCreator}` },
      payload: { period: '30d' },
    });
    expect(issueRes.statusCode).toBe(200);
    const { token, printPath } = issueRes.json();
    expect(typeof token).toBe('string');
    expect(printPath).toContain('/analytics/print?period=30d');

    const verifyRes = await app.inject({
      method: 'GET',
      url: `/analytics/verify-token?token=${encodeURIComponent(token)}`,
    });
    expect(verifyRes.statusCode).toBe(200);
    const body = verifyRes.json();
    expect(body.valid).toBe(true);
    expect(body.user.username).toBe('creator_v454');
    expect(body.overview.content.posts).toBe(1);

    const badRes = await app.inject({
      method: 'GET',
      url: '/analytics/verify-token?token=invalid.token.value',
    });
    expect(badRes.statusCode).toBe(401);
  });

  // === Admin CSV & Bulk Export (3) ===

  it('7. Admin platform CSV export returns exact columns and rejects non-admin', async () => {
    const denied = await app.inject({
      method: 'GET',
      url: '/admin/analytics/export/csv?period=7d',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(denied.statusCode).toBe(403);

    const todayKey = new Date().toISOString().slice(0, 10);
    await db.collection('posts').insertOne({
      authorId: creatorId,
      body: 'Platform post',
      likeCount: 0,
      commentCount: 0,
      deleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await app.inject({
      method: 'GET',
      url: `/admin/analytics/export/csv?from=${todayKey}&to=${todayKey}`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.body.trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'Date,Users Total,Users New,Users Active,Posts,Reels,Stories,Messages,Calls,Reports Pending,Reports Resolved,Bans'
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(todayKey);
  });

  it('8. Admin bulk export produces detailed CSVs for users, content (unblocked), and moderation', async () => {
    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);
    // Block between admin and creator must NOT filter out content in admin bulk export
    await db.collection('blocks').insertOne({ blockerId: adminId, blockedId: creatorId, createdAt: now });
    const postId = new ObjectId();
    await db.collection('posts').insertOne({
      _id: postId,
      authorId: creatorId,
      body: 'Bulk exported post',
      likeCount: 2,
      commentCount: 0,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('reports').insertOne({
      reporterId: viewerId,
      targetType: 'post',
      targetId: postId.toString(),
      targetOwnerId: creatorId,
      reason: 'spam',
      status: 'resolved',
      resolvedBy: adminId,
      resolvedAt: now,
      resolutionNote: 'Checked',
      createdAt: now,
    });

    const usersRes = await app.inject({
      method: 'POST',
      url: '/admin/analytics/export/bulk',
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { type: 'users', period: '30d', format: 'csv' },
    });
    expect(usersRes.statusCode).toBe(200);
    expect(usersRes.body).toContain('User ID,Username,Name,Signup Date,Last Active');
    expect(usersRes.body).toContain('viewer_v454');

    const contentRes = await app.inject({
      method: 'POST',
      url: '/admin/analytics/export/bulk',
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { type: 'content', from: todayKey, to: todayKey, format: 'csv' },
    });
    expect(contentRes.statusCode).toBe(200);
    expect(contentRes.body).toContain('Content Type,Content ID,Author ID,Author Username');
    expect(contentRes.body).toContain(postId.toString());

    // Reset rate limit only to test third bulk type (moderation) separately cleanly in test 9
    await clearRedis();
    const modRes = await app.inject({
      method: 'POST',
      url: '/admin/analytics/export/bulk',
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { type: 'moderation', period: '7d', format: 'csv' },
    });
    expect(modRes.statusCode).toBe(200);
    expect(modRes.body).toContain('Report ID,Created At,Reporter ID,Target Type,Target ID');
    expect(modRes.body).toContain('admin_v454');
  });

  it('9. Admin bulk export enforces 2/day rate limit', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/admin/analytics/export/bulk',
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { type: 'users', period: '7d', format: 'csv' },
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: 'POST',
      url: '/admin/analytics/export/bulk',
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { type: 'users', period: '7d', format: 'csv' },
    });
    expect(limited.statusCode).toBe(429);
  });

  // === Custom Date Range Validation (3) ===

  it('10. Custom from/to filter works on /analytics/me/* and /admin/analytics/*', async () => {
    const now = new Date();
    const d15 = new Date(now.getTime() - 15 * 86_400_000);
    const d5 = new Date(now.getTime() - 5 * 86_400_000);

    await db.collection('posts').insertMany([
      { authorId: creatorId, body: 'Out of window #old', hashtags: ['old'], likeCount: 0, commentCount: 0, deleted: false, createdAt: d15, updatedAt: d15 },
      { authorId: creatorId, body: 'In window #fresh', hashtags: ['fresh'], likeCount: 0, commentCount: 0, deleted: false, createdAt: d5, updatedAt: d5 },
    ]);

    const fromKey = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
    const toKey = now.toISOString().slice(0, 10);

    const meRes = await app.inject({
      method: 'GET',
      url: `/analytics/me/overview?from=${fromKey}&to=${toKey}`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().from).toBe(fromKey);
    expect(meRes.json().to).toBe(toKey);
    expect(meRes.json().content.posts).toBe(1);

    const hashRes = await app.inject({
      method: 'GET',
      url: `/analytics/me/hashtags?from=${fromKey}&to=${toKey}`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(hashRes.statusCode).toBe(200);
    expect(hashRes.json().hashtags.map((h: any) => h.tag)).toEqual(['fresh']);

    const admRes = await app.inject({
      method: 'GET',
      url: `/admin/analytics/overview?from=${fromKey}&to=${toKey}`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(admRes.statusCode).toBe(200);
    expect(admRes.json().from).toBe(fromKey);
    expect(admRes.json().content.postsCreated).toBe(1);
  });

  it('11. Custom range validation rejects from > to, missing partner, and > 365 days with 400', async () => {
    const badOrder = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview?from=2026-11-20&to=2026-11-10',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(badOrder.statusCode).toBe(400);

    const missingTo = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview?from=2026-11-10',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(missingTo.statusCode).toBe(400);

    const tooLong = await app.inject({
      method: 'GET',
      url: '/admin/analytics/overview?from=2025-01-01&to=2026-06-01',
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it('12. Custom range rejects from < accountCreation - 1 day on /analytics/me/* while permitting -1 day', async () => {
    const now = new Date();
    const yesterdayKey = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const todayKey = now.toISOString().slice(0, 10);
    const fiveDaysAgoKey = new Date(now.getTime() - 5 * 86_400_000).toISOString().slice(0, 10);

    // viewerId was created today; yesterday (createdAt - 1 day) is allowed
    const allowedRes = await app.inject({
      method: 'GET',
      url: `/analytics/me/overview?from=${yesterdayKey}&to=${todayKey}`,
      headers: { authorization: `Bearer ${tokenViewer}` },
    });
    expect(allowedRes.statusCode).toBe(200);

    // 5 days ago precedes createdAt - 1 day -> 400
    const rejectedRes = await app.inject({
      method: 'GET',
      url: `/analytics/me/overview?from=${fiveDaysAgoKey}&to=${todayKey}`,
      headers: { authorization: `Bearer ${tokenViewer}` },
    });
    expect(rejectedRes.statusCode).toBe(400);
  });

  // === Period Comparison Mode (2) ===

  it('13. /analytics/me/overview?compare=true returns comparison window and percentage deltas', async () => {
    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    const pOld = new ObjectId();
    const pNew1 = new ObjectId();
    const pNew2 = new ObjectId();

    await db.collection('posts').insertMany([
      { _id: pOld, authorId: creatorId, body: 'Prev post', likeCount: 1, commentCount: 0, deleted: false, createdAt: tenDaysAgo, updatedAt: tenDaysAgo },
      { _id: pNew1, authorId: creatorId, body: 'Curr post 1', likeCount: 2, commentCount: 0, deleted: false, createdAt: now, updatedAt: now },
      { _id: pNew2, authorId: creatorId, body: 'Curr post 2', likeCount: 2, commentCount: 0, deleted: false, createdAt: now, updatedAt: now },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview?period=7d&compare=true',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.content.posts).toBe(2);
    expect(body.engagement.likes).toBe(4);
    expect(body.comparison).toBeDefined();
    expect(body.comparison.content.posts).toBe(1);
    expect(body.comparison.engagement.likes).toBe(1);
    expect(body.deltas.posts).toBe(100);
    expect(body.deltas.likes).toBe(300);
  });

  it('14. /admin/analytics/overview?compare=true returns prior comparison snapshot and deltas', async () => {
    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000);
    await db.collection('posts').insertMany([
      { authorId: creatorId, body: 'Prev p', likeCount: 0, commentCount: 0, deleted: false, createdAt: tenDaysAgo, updatedAt: tenDaysAgo },
      { authorId: creatorId, body: 'Curr p1', likeCount: 0, commentCount: 0, deleted: false, createdAt: now, updatedAt: now },
      { authorId: creatorId, body: 'Curr p2', likeCount: 0, commentCount: 0, deleted: false, createdAt: now, updatedAt: now },
      { authorId: creatorId, body: 'Curr p3', likeCount: 0, commentCount: 0, deleted: false, createdAt: now, updatedAt: now },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: '/admin/analytics/overview?period=7d&compare=true',
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.content.postsCreated).toBe(3);
    expect(body.comparison.content.postsCreated).toBe(1);
    expect(body.deltas.postsCreated).toBe(200);
  });

  // === Scheduled Reports (4) ===

  it('15. Report schedules support create, list, update, preview PDF, and idempotent delete', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/analytics/me/reports/schedules',
      headers: { authorization: `Bearer ${tokenCreator}` },
      payload: {
        scheduleType: 'weekly',
        dayOfWeek: 'mon',
        timeOfDay: '09:00',
        timezone: 'Asia/Kolkata',
        email: 'creator@nebron.io',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const schedule = createRes.json().schedule;
    expect(schedule.scheduleType).toBe('weekly');
    expect(schedule.active).toBe(true);

    const listRes = await app.inject({
      method: 'GET',
      url: '/analytics/me/reports/schedules',
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().schedules).toHaveLength(1);

    const updateRes = await app.inject({
      method: 'PUT',
      url: `/analytics/me/reports/schedules/${schedule.id}`,
      headers: { authorization: `Bearer ${tokenCreator}` },
      payload: {
        scheduleType: 'monthly',
        dayOfMonth: 15,
        timeOfDay: '14:00',
        timezone: 'UTC',
      },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().schedule.scheduleType).toBe('monthly');
    expect(updateRes.json().schedule.dayOfMonth).toBe(15);

    const previewRes = await app.inject({
      method: 'GET',
      url: `/analytics/me/reports/schedules/${schedule.id}/preview`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.headers['content-type']).toBe('application/pdf');
    expect(previewRes.rawPayload.slice(0, 8).toString('utf8').startsWith('%PDF-1.4')).toBe(true);

    const del1 = await app.inject({
      method: 'DELETE',
      url: `/analytics/me/reports/schedules/${schedule.id}`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(del1.statusCode).toBe(200);

    const del2 = await app.inject({
      method: 'DELETE',
      url: `/analytics/me/reports/schedules/${schedule.id}`,
      headers: { authorization: `Bearer ${tokenCreator}` },
    });
    expect(del2.statusCode).toBe(200);
  });

  it('16. Enforces max 3 active schedules per user', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/analytics/me/reports/schedules',
        headers: { authorization: `Bearer ${tokenCreator}` },
        payload: {
          scheduleType: 'weekly',
          dayOfWeek: 'mon',
          timeOfDay: '09:00',
          timezone: 'UTC',
          email: `c${i}@nebron.io`,
        },
      });
      expect(res.statusCode).toBe(201);
    }

    const fourth = await app.inject({
      method: 'POST',
      url: '/analytics/me/reports/schedules',
      headers: { authorization: `Bearer ${tokenCreator}` },
      payload: {
        scheduleType: 'monthly',
        dayOfMonth: 1,
        timeOfDay: '09:00',
        timezone: 'UTC',
        email: 'c4@nebron.io',
      },
    });
    expect(fourth.statusCode).toBe(400);
    expect(fourth.json().error.code).toBe('max_schedules_reached');
  });

  it('17. report-sender job matches timezone clock and sends PDF attachment via Resend', async () => {
    // Monday 2026-11-30 03:30 UTC is 09:00 IST (Asia/Kolkata)
    const targetUtc = new Date('2026-11-30T03:30:00.000Z');
    await db.collection('report_schedules').insertOne({
      userId: creatorId,
      scheduleType: 'weekly',
      dayOfWeek: 'mon',
      timeOfDay: '09:00',
      timezone: 'Asia/Kolkata',
      email: 'digest@nebron.io',
      active: true,
      lastSentAt: null,
      createdAt: targetUtc,
      updatedAt: targetUtc,
    });

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email-123' }),
    });

    const res = await runScheduledReports({
      db,
      now: targetUtc,
      fetchFn: mockFetch as any,
      resendApiKey: 're_test_key_123',
    });

    expect(res.sent).toBe(1);
    expect(res.errors).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, reqInit] = mockFetch.mock.calls[0];
    const sentBody = JSON.parse(reqInit.body);
    expect(sentBody.to).toBe('digest@nebron.io');
    expect(sentBody.subject).toBe('Your weekly Nebron analytics');
    expect(sentBody.attachments[0].filename).toContain('.pdf');
    expect(Buffer.from(sentBody.attachments[0].content, 'base64').toString('utf8').startsWith('%PDF-1.4')).toBe(true);
  });

  it('18. report-sender is idempotent within same week and updates lastSentAt even when RESEND_API_KEY is blank', async () => {
    const targetUtc = new Date('2026-11-30T03:30:00.000Z'); // Mon 09:00 Asia/Kolkata
    const ins = await db.collection('report_schedules').insertOne({
      userId: creatorId,
      scheduleType: 'weekly',
      dayOfWeek: 'mon',
      timeOfDay: '09:00',
      timezone: 'Asia/Kolkata',
      email: 'nokey@nebron.io',
      active: true,
      lastSentAt: null,
      createdAt: targetUtc,
      updatedAt: targetUtc,
    });

    const mockFetch = vi.fn();
    const first = await runScheduledReports({
      db,
      now: targetUtc,
      fetchFn: mockFetch as any,
      resendApiKey: '',
    });
    expect(first.skippedNoApiKey).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();

    const updated = await db.collection('report_schedules').findOne({ _id: ins.insertedId });
    expect(updated?.lastSentAt).toBeTruthy();

    // Second run 15 minutes later in same week/hour slot should not re-process
    const second = await runScheduledReports({
      db,
      now: new Date(targetUtc.getTime() + 15 * 60_000),
      fetchFn: mockFetch as any,
      resendApiKey: 're_test_key_123',
    });
    expect(second.sent).toBe(0);
    expect(second.skippedNoApiKey).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
