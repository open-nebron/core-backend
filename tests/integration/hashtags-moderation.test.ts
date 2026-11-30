import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Hashtag Following & Moderation (B1-2)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const adminId = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userCap = crypto.randomUUID();

  let tokenAdmin: string;
  let tokenUserA: string;
  let tokenUserB: string;
  let tokenUserCap: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_b1_2_hashtags_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenAdmin = await createMockAccessToken({ sub: adminId, email: 'admin@nebron.io' });
    tokenUserA = await createMockAccessToken({ sub: userA, email: 'usera@nebron.io' });
    tokenUserB = await createMockAccessToken({ sub: userB, email: 'userb@nebron.io' });
    tokenUserCap = await createMockAccessToken({ sub: userCap, email: 'usercap@nebron.io' });

    const now = new Date();
    await db.collection('profiles').insertMany([
      {
        userId: adminId,
        username: 'mod_admin',
        name: 'Admin',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        isAdmin: true,
        verified: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userA,
        username: 'alice_tags',
        name: 'Alice',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        verified: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userB,
        username: 'bob_tags',
        name: 'Bob',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        verified: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userCap,
        username: 'cap_tags',
        name: 'Cap User',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        verified: false,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    app = await buildApp();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
  });

  describe('Hashtag following (7)', () => {
    it('follow and unfollow hashtag work idempotently', async () => {
      const f1 = await app.inject({
        method: 'POST',
        url: '/hashtags/photography/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(f1.statusCode).toBe(204);

      const f2 = await app.inject({
        method: 'POST',
        url: '/hashtags/photography/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(f2.statusCode).toBe(204);

      const summary = await app.inject({
        method: 'GET',
        url: '/hashtags/photography',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({
        tag: 'photography',
        followerCount: 1,
        followedByViewer: true,
        banned: false,
      });

      const u1 = await app.inject({
        method: 'DELETE',
        url: '/hashtags/photography/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(u1.statusCode).toBe(204);

      const u2 = await app.inject({
        method: 'DELETE',
        url: '/hashtags/photography/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(u2.statusCode).toBe(204);
    });

    it('enforces cap of 100 followed hashtags with 429 too_many_follows', async () => {
      const docs = Array.from({ length: 100 }, (_, i) => ({
        userId: userCap,
        tag: `captag_${i}`,
        createdAt: new Date(Date.now() - i * 1000),
      }));
      await db.collection('hashtag_follows').insertMany(docs);

      const res = await app.inject({
        method: 'POST',
        url: '/hashtags/one_hundred_first/follow',
        headers: { authorization: `Bearer ${tokenUserCap}` },
      });
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('too_many_follows');
    });

    it('rejects invalid tag format with 400 invalid_tag', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/hashtags/invalid!tag/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('invalid_tag');
    });

    it('returns paginated followed hashtags list', async () => {
      await app.inject({
        method: 'POST',
        url: '/hashtags/nature/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      await app.inject({
        method: 'POST',
        url: '/hashtags/architecture/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });

      const p1 = await app.inject({
        method: 'GET',
        url: '/users/me/followed-hashtags?limit=1',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(p1.statusCode).toBe(200);
      expect(p1.json().data.length).toBe(1);
      expect(p1.json().hasMore).toBe(true);

      const p2 = await app.inject({
        method: 'GET',
        url: `/users/me/followed-hashtags?limit=5&before=${encodeURIComponent(p1.json().data[0].followedAt)}`,
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(p2.statusCode).toBe(200);
      expect(p2.json().data.length).toBe(1);
    });

    it('GET /feed?includeFollowedTags=true blends posts from followed tags', async () => {
      const postRes = await app.inject({
        method: 'POST',
        url: '/posts',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { body: 'Golden light #nature' },
      });
      expect(postRes.statusCode).toBe(201);

      const feedWithout = await app.inject({
        method: 'GET',
        url: '/feed',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(feedWithout.json().data.length).toBe(0);

      const feedWith = await app.inject({
        method: 'GET',
        url: '/feed?includeFollowedTags=true',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(feedWith.statusCode).toBe(200);
      expect(feedWith.json().data.length).toBe(1);
      expect(feedWith.json().data[0].hashtags).toContain('nature');
    });

    it('rejects following a banned tag with 400 and excludes banned followed tags from feed', async () => {
      await app.inject({
        method: 'POST',
        url: '/hashtags/restricted_tag/follow',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      await app.inject({
        method: 'POST',
        url: '/posts',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { body: 'Post with #restricted_tag' },
      });

      const banRes = await app.inject({
        method: 'POST',
        url: '/admin/hashtags/restricted_tag/ban',
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Violates community policy for testing.' },
      });
      expect(banRes.statusCode).toBe(204);

      const followBanned = await app.inject({
        method: 'POST',
        url: '/hashtags/restricted_tag/follow',
        headers: { authorization: `Bearer ${tokenUserB}` },
      });
      expect(followBanned.statusCode).toBe(400);
      expect(followBanned.json().error.code).toBe('hashtag_banned');

      const feedTagOnly = await app.inject({
        method: 'GET',
        url: '/feed/followed-hashtags',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(feedTagOnly.statusCode).toBe(200);
      expect(
        feedTagOnly.json().data.some((p: any) => p.hashtags.includes('restricted_tag'))
      ).toBe(false);
    });
  });

  describe('Hashtag moderation (7)', () => {
    it('admin ban inserts banned_hashtags idempotently and queues existing posts', async () => {
      await app.inject({
        method: 'POST',
        url: '/posts',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { body: 'Existing post using #spamwave' },
      });

      const b1 = await app.inject({
        method: 'POST',
        url: '/admin/hashtags/spamwave/ban',
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Coordinated spam campaign.' },
      });
      expect(b1.statusCode).toBe(204);

      const b2 = await app.inject({
        method: 'POST',
        url: '/admin/hashtags/spamwave/ban',
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Coordinated spam campaign.' },
      });
      expect(b2.statusCode).toBe(204);

      const bannedRow = await db.collection('banned_hashtags').findOne({ tag: 'spamwave' });
      expect(bannedRow).toBeTruthy();

      const queueRow = await db.collection('moderation_queue').findOne({
        'metadata.tag': 'spamwave',
        status: 'pending',
      });
      expect(queueRow).toBeTruthy();
    });

    it('GET /hashtags/:tag/posts returns 404 hashtag_banned when banned', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/hashtags/spamwave/posts',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('hashtag_banned');
      expect(res.json().error.reason).toBe('Coordinated spam campaign.');
    });

    it('GET /hashtags/trending excludes banned hashtags', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/hashtags/trending?limit=50',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().some((t: any) => t.tag === 'spamwave')).toBe(false);
    });

    it('GET /admin/hashtags/banned lists banned hashtags with affectedContentCount', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/admin/hashtags/banned',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(200);
      const found = res.json().data.find((b: any) => b.tag === 'spamwave');
      expect(found).toBeTruthy();
      expect(found.affectedContentCount).toBeGreaterThanOrEqual(1);
    });

    it('GET /search/social excludes posts with banned hashtags', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/search/social?q=spamwave&type=posts',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().items.some((p: any) => p.hashtags?.includes('spamwave'))).toBe(false);
    });

    it('DELETE /admin/hashtags/:tag/ban unbans tag and restores trending visibility', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/hashtags/spamwave/ban',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(204);

      const trending = await app.inject({
        method: 'GET',
        url: '/hashtags/trending?limit=50',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(trending.statusCode).toBe(200);
      expect(trending.json().some((t: any) => t.tag === 'spamwave')).toBe(true);
    });
  });

  describe('Queue mode on creation & moderation actions (4)', () => {
    let queuedPostId: string;
    let queueEntryId1: string;
    let queueEntryId2: string;

    it('creating a post with banned tag succeeds and adds moderation_queue entry with metadata', async () => {
      await app.inject({
        method: 'POST',
        url: '/admin/hashtags/badtag/ban',
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Disallowed hashtag for testing.' },
      });

      const createRes = await app.inject({
        method: 'POST',
        url: '/posts',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { body: 'Testing queued moderation #badtag hello world' },
      });
      expect(createRes.statusCode).toBe(201);
      queuedPostId = createRes.json().id;

      const qRes = await app.inject({
        method: 'GET',
        url: '/admin/moderation/queue?status=pending&type=post',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(qRes.statusCode).toBe(200);
      const entry = qRes.json().data.find((e: any) => e.contentId === queuedPostId);
      expect(entry).toBeTruthy();
      expect(entry.metadata.tag).toBe('badtag');
      expect(entry.metadata.contentPreview).toContain('Testing queued moderation');
      queueEntryId1 = entry.id;
    });

    it('POST /admin/moderation/queue/:id/approve marks entry approved and keeps post visible', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/moderation/queue/${queueEntryId1}/approve`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(204);

      const postGet = await app.inject({
        method: 'GET',
        url: `/posts/${queuedPostId}`,
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(postGet.statusCode).toBe(200);
    });

    it('POST /admin/moderation/queue/:id/remove marks entry removed and soft-deletes post', async () => {
      const p2 = await app.inject({
        method: 'POST',
        url: '/posts',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { body: 'Second post to remove #badtag' },
      });
      expect(p2.statusCode).toBe(201);
      const p2Id = p2.json().id;

      const qRes = await app.inject({
        method: 'GET',
        url: '/admin/moderation/queue?status=pending&type=post',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      queueEntryId2 = qRes.json().data.find((e: any) => e.contentId === p2Id).id;

      const rem = await app.inject({
        method: 'POST',
        url: `/admin/moderation/queue/${queueEntryId2}/remove`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(rem.statusCode).toBe(204);

      const postGet = await app.inject({
        method: 'GET',
        url: `/posts/${p2Id}`,
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(postGet.statusCode).toBe(404);
    });
  });
});
