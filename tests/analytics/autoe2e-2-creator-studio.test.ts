import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { Redis } from 'ioredis';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { getRedisClient } from '../../src/db/redis.js';
import { jwksService } from '../../src/auth/jwks.js';
import { profileService } from '../../src/modules/profiles/profile.service.js';
import { runAnalyticsRollup } from '../../src/jobs/analytics-rollup.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Creator Studio Gating (AUTOE2E-2)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;
  let redis: Redis;

  const userPublic = crypto.randomUUID();
  const userPrivate = crypto.randomUUID();
  const viewerId = crypto.randomUUID();
  const adminId = crypto.randomUUID();

  let tokenPublic: string;
  let tokenPrivate: string;
  let tokenViewer: string;
  let tokenAdmin: string;

  async function clearRedisKeys() {
    if (!redis) return;
    for (const uid of [userPublic, userPrivate, viewerId, adminId]) {
      const patterns = [
        `ratelimit:*:${uid}:*`,
        `impression:*:${uid}`,
        `profile_visit:*:${uid}`,
        `profile_visit:${uid}:*`,
        `rel:blocked:${uid}`,
      ];
      for (const pattern of patterns) {
        const keys = await redis.keys(pattern);
        if (keys.length > 0) await redis.del(...keys);
      }
    }
  }

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_autoe2e_2_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;
    redis = getRedisClient();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenPublic = await createMockAccessToken({ sub: userPublic, email: 'pub@nebron.io' });
    tokenPrivate = await createMockAccessToken({ sub: userPrivate, email: 'priv@nebron.io' });
    tokenViewer = await createMockAccessToken({ sub: viewerId, email: 'viewer@nebron.io' });
    tokenAdmin = await createMockAccessToken({ sub: adminId, email: 'admin@nebron.io' });

    app = await buildApp();
  });

  afterAll(async () => {
    await clearRedisKeys();
    await app?.close();
    await db?.dropDatabase();
    await mongoDb.closeMongo();
    await client?.close();
  });

  beforeEach(async () => {
    await clearRedisKeys();
    for (const col of [
      'profiles',
      'posts',
      'reels',
      'impressions',
      'content_views',
      'profile_visits',
      'follows',
      'follow_sources',
      'analytics_daily',
      'creator_daily_stats',
      'report_schedules',
    ]) {
      await db.collection(col).deleteMany({});
    }

    const now = new Date();
    await db.collection('profiles').insertMany([
      {
        userId: userPublic,
        username: 'pub_creator',
        name: 'Public Creator',
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        isPrivate: false,
        enableCreatorStudio: false,
        followerCount: 10,
        followingCount: 0,
        postCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userPrivate,
        username: 'priv_user',
        name: 'Private User',
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        isPrivate: true,
        enableCreatorStudio: true,
        followerCount: 5,
        followingCount: 0,
        postCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: viewerId,
        username: 'viewer_u',
        name: 'Viewer',
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        isPrivate: false,
        enableCreatorStudio: false,
        followerCount: 0,
        followingCount: 0,
        postCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: adminId,
        username: 'admin_u',
        name: 'Admin',
        isAdmin: true,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        isPrivate: false,
        enableCreatorStudio: false,
        followerCount: 0,
        followingCount: 0,
        postCount: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  it('1. New registered profile defaults enableCreatorStudio to false and GET /me returns it', async () => {
    const newId = crypto.randomUUID();
    const newToken = await createMockAccessToken({ sub: newId, email: 'fresh_studio@nebron.io' });
    const created = await profileService.createProfileFromEvent(newId, 'fresh_studio@nebron.io');
    expect(created.enableCreatorStudio).toBe(false);

    const res = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${newToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().enableCreatorStudio).toBe(false);
  });

  it('2. Startup migration backfills enableCreatorStudio=false on existing profiles without the field', async () => {
    const legacyId = crypto.randomUUID();
    await db.collection('profiles').insertOne({
      userId: legacyId,
      username: 'legacy_no_studio_field',
      name: null,
      language: 'en',
      theme: 'system',
      avatarKey: null,
      bannerKey: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await mongoDb.initMongoIndexes(db);
    const updated = await db.collection('profiles').findOne({ userId: legacyId });
    expect(updated?.enableCreatorStudio).toBe(false);
  });

  it('3. PATCH /me persists enableCreatorStudio toggle on and off', async () => {
    const enableRes = await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { enableCreatorStudio: true },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().enableCreatorStudio).toBe(true);

    const getRes = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().enableCreatorStudio).toBe(true);

    const disableRes = await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { enableCreatorStudio: false },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().enableCreatorStudio).toBe(false);
  });

  it('4. Rejects all /analytics/me/* and /analytics/live endpoints with 403 creator_studio_disabled when disabled', async () => {
    const endpoints: Array<{ method: 'GET' | 'POST'; url: string }> = [
      { method: 'GET', url: '/analytics/me/overview' },
      { method: 'GET', url: '/analytics/me/posts' },
      { method: 'GET', url: '/analytics/me/reels' },
      { method: 'GET', url: '/analytics/me/stories' },
      { method: 'GET', url: '/analytics/me/audience' },
      { method: 'GET', url: '/analytics/me/hashtags' },
      { method: 'GET', url: '/analytics/me/best-time' },
      { method: 'GET', url: '/analytics/me/audience/activity' },
      { method: 'GET', url: '/analytics/me/audience/growth' },
      { method: 'GET', url: '/analytics/me/audience/sources' },
      { method: 'GET', url: '/analytics/me/export/csv' },
      { method: 'GET', url: '/analytics/me/export/pdf' },
      { method: 'POST', url: '/analytics/me/export/print-token' },
      { method: 'GET', url: '/analytics/me/reports/schedules' },
      { method: 'GET', url: '/analytics/me/live' },
      { method: 'GET', url: '/analytics/live' },
    ];

    for (const ep of endpoints) {
      const res = await app.inject({
        method: ep.method,
        url: ep.url,
        headers: { authorization: `Bearer ${tokenPublic}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('creator_studio_disabled');
    }
  });

  it('5. Rejects /analytics/me/* with 403 private_account_no_analytics for private accounts even if enableCreatorStudio=true', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview',
      headers: { authorization: `Bearer ${tokenPrivate}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('private_account_no_analytics');

    const liveRes = await app.inject({
      method: 'GET',
      url: '/analytics/live',
      headers: { authorization: `Bearer ${tokenPrivate}` },
    });
    expect(liveRes.statusCode).toBe(403);
    expect(liveRes.json().error.code).toBe('private_account_no_analytics');
  });

  it('6. Enabling Creator Studio grants access and toggling private -> public preserves setting and data', async () => {
    // Public account enables studio
    await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { enableCreatorStudio: true },
    });

    const okRes = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview',
      headers: { authorization: `Bearer ${tokenPublic}` },
    });
    expect(okRes.statusCode).toBe(200);

    // Switch account private -> gated with private_account_no_analytics
    await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { isPrivate: true },
    });
    const gatedRes = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview',
      headers: { authorization: `Bearer ${tokenPublic}` },
    });
    expect(gatedRes.statusCode).toBe(403);
    expect(gatedRes.json().error.code).toBe('private_account_no_analytics');

    // Switch back public -> setting was preserved and overview works again
    await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { isPrivate: false },
    });
    const restoredRes = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview',
      headers: { authorization: `Bearer ${tokenPublic}` },
    });
    expect(restoredRes.statusCode).toBe(200);
    expect(restoredRes.json().enableCreatorStudio).toBeUndefined();
  });

  it('7. Admin analytics endpoints remain unaffected when admin enableCreatorStudio is false', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/admin/analytics/overview?period=30d',
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('8. Always collects beacons for public accounts even when studio is disabled, but skips private accounts', async () => {
    const pubPostRes = await app.inject({
      method: 'POST',
      url: '/posts',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { body: 'Public post with studio disabled' },
    });
    const pubPostId = pubPostRes.json().id;

    const privPostRes = await app.inject({
      method: 'POST',
      url: '/posts',
      headers: { authorization: `Bearer ${tokenPrivate}` },
      payload: { body: 'Private post no tracking' },
    });
    const privPostId = privPostRes.json().id;

    const pubReelId = new ObjectId().toString();
    const privReelId = new ObjectId().toString();
    const now = new Date();
    await db.collection('reels').insertMany([
      {
        _id: new ObjectId(pubReelId),
        authorId: userPublic,
        caption: 'Pub reel',
        videoKey: 'a.mp4',
        videoUrl: 'https://cdn.test/a.mp4',
        duration: 15,
        deleted: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: new ObjectId(privReelId),
        authorId: userPrivate,
        caption: 'Priv reel',
        videoKey: 'b.mp4',
        videoUrl: 'https://cdn.test/b.mp4',
        duration: 15,
        deleted: false,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await app.inject({
      method: 'POST',
      url: '/analytics/impression',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { contentType: 'post', contentId: pubPostId, source: 'feed' },
    });
    await app.inject({
      method: 'POST',
      url: '/analytics/impression',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { contentType: 'post', contentId: privPostId, source: 'feed' },
    });

    await app.inject({
      method: 'POST',
      url: '/analytics/view-start',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { contentType: 'reel', contentId: pubReelId, source: 'feed' },
    });
    const privViewRes = await app.inject({
      method: 'POST',
      url: '/analytics/view-start',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { contentType: 'reel', contentId: privReelId, source: 'feed' },
    });
    expect(privViewRes.statusCode).toBe(201);
    expect(privViewRes.json().viewId).toBe('');

    await app.inject({
      method: 'POST',
      url: '/analytics/profile-visit',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { visitedUserId: userPublic },
    });
    await app.inject({
      method: 'POST',
      url: '/analytics/profile-visit',
      headers: { authorization: `Bearer ${tokenViewer}` },
      payload: { visitedUserId: userPrivate },
    });

    expect(await db.collection('impressions').countDocuments({ contentId: pubPostId })).toBe(1);
    expect(await db.collection('impressions').countDocuments({ contentId: privPostId })).toBe(0);
    expect(await db.collection('content_views').countDocuments({ contentId: pubReelId })).toBe(1);
    expect(await db.collection('content_views').countDocuments({ contentId: privReelId })).toBe(0);
    expect(await db.collection('profile_visits').countDocuments({ visitedUserId: userPublic })).toBe(1);
    expect(await db.collection('profile_visits').countDocuments({ visitedUserId: userPrivate })).toBe(0);

    // Later enabling Creator Studio immediately reveals historical impressions/visits
    await app.inject({
      method: 'PATCH',
      url: '/me',
      headers: { authorization: `Bearer ${tokenPublic}` },
      payload: { enableCreatorStudio: true },
    });
    const ov = await app.inject({
      method: 'GET',
      url: '/analytics/me/overview',
      headers: { authorization: `Bearer ${tokenPublic}` },
    });
    expect(ov.statusCode).toBe(200);
    expect(ov.json().profileVisits).toBe(1);
    expect(ov.json().engagement.impressions).toBeGreaterThanOrEqual(1);
  });

  it('9. Follow source tracking skips disabled or private accounts and records when enabled', async () => {
    // Public with studio disabled -> skip follow_sources
    const res1 = await app.inject({
      method: 'POST',
      url: `/users/${userPublic}/follow`,
      headers: { authorization: `Bearer ${tokenViewer}`, 'x-follow-source': 'profile' },
    });
    expect(res1.statusCode).toBe(204);
    expect(
      await db.collection('follow_sources').countDocuments({ followerId: viewerId, followingId: userPublic })
    ).toBe(0);

    // Unfollow, enable Creator Studio, then follow again -> records follow_sources
    await app.inject({
      method: 'DELETE',
      url: `/users/${userPublic}/follow`,
      headers: { authorization: `Bearer ${tokenViewer}` },
    });
    await db.collection('profiles').updateOne(
      { userId: userPublic },
      { $set: { enableCreatorStudio: true } }
    );
    const res2 = await app.inject({
      method: 'POST',
      url: `/users/${userPublic}/follow`,
      headers: { authorization: `Bearer ${tokenViewer}`, 'x-follow-source': 'reel' },
    });
    expect(res2.statusCode).toBe(204);
    const row = await db.collection('follow_sources').findOne({ followerId: viewerId, followingId: userPublic });
    expect(row?.source).toBe('reel');
  });

  it('10. Rollup job skips creator_daily_stats for private or studio-disabled accounts', async () => {
    const yesterday = new Date(Date.now() - 86_400_000);
    const pubEnabled = crypto.randomUUID();
    await db.collection('profiles').insertOne({
      userId: pubEnabled,
      username: 'pub_enabled_rollup',
      name: 'Enabled Rollup',
      language: 'en',
      theme: 'system',
      avatarKey: null,
      bannerKey: null,
      isPrivate: false,
      enableCreatorStudio: true,
      followerCount: 4,
      followingCount: 0,
      postCount: 1,
      createdAt: yesterday,
      updatedAt: yesterday,
    });

    await db.collection('posts').insertMany([
      { authorId: userPublic, body: 'Disabled user post', deleted: false, createdAt: yesterday, updatedAt: yesterday },
      { authorId: userPrivate, body: 'Private user post', deleted: false, createdAt: yesterday, updatedAt: yesterday },
      { authorId: pubEnabled, body: 'Enabled user post', deleted: false, createdAt: yesterday, updatedAt: yesterday },
    ]);

    const res = await runAnalyticsRollup(yesterday, db);
    expect(res.errors).toEqual([]);

    expect(await db.collection('creator_daily_stats').countDocuments({ userId: userPublic })).toBe(0);
    expect(await db.collection('creator_daily_stats').countDocuments({ userId: userPrivate })).toBe(0);
    expect(await db.collection('creator_daily_stats').countDocuments({ userId: pubEnabled })).toBe(1);
  });
});
