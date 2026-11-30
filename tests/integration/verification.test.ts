import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Verification Module (B1-1)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const adminId = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userC = crypto.randomUUID();

  let tokenAdmin: string;
  let tokenUserA: string;
  let tokenUserB: string;
  let tokenUserC: string;

  const validReason = 'A'.repeat(120);

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_verification_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenAdmin = await createMockAccessToken({ sub: adminId, email: 'admin@nebron.io' });
    tokenUserA = await createMockAccessToken({ sub: userA, email: 'usera@nebron.io' });
    tokenUserB = await createMockAccessToken({ sub: userB, email: 'userb@nebron.io' });
    tokenUserC = await createMockAccessToken({ sub: userC, email: 'userc@nebron.io' });

    const now = new Date();
    await db.collection('profiles').insertMany([
      {
        userId: adminId,
        username: 'verif_admin',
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
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userA,
        username: 'creator_alpha',
        name: 'Creator Alpha',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        followerCount: 150,
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userB,
        username: 'brand_beta',
        name: 'Brand Beta',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        followerCount: 400,
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userC,
        username: 'journalist_gamma',
        name: 'Journalist Gamma',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'system',
        avatarKey: null,
        bannerKey: null,
        followerCount: 90,
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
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

  describe('User flow', () => {
    it('GET /verification/status returns initial unverified state', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/verification/status',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        verified: false,
        category: null,
        verifiedAt: null,
        pendingRequest: null,
        lastRejection: null,
      });
    });

    it('POST /verification/request creates pending row without changing profile', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
        payload: {
          category: 'creator',
          reason: validReason,
          documentUrl: 'https://example.com/portfolio',
        },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.status).toBe('pending');
      expect(body.id).toBeTruthy();

      const profile = await db.collection('profiles').findOne({ userId: userA });
      expect(profile?.verified).toBe(false);

      const statusRes = await app.inject({
        method: 'GET',
        url: '/verification/status',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(statusRes.json().pendingRequest).toMatchObject({
        id: body.id,
        category: 'creator',
      });
    });

    it('POST /verification/request rejects duplicate pending request with 409', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
        payload: { category: 'creator', reason: validReason },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('request_pending');
    });

    it('DELETE /verification/request cancels pending request and returns 204', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(204);

      const row = await db.collection('verification_requests').findOne({ userId: userA, status: 'pending' });
      expect(row).toBeNull();
    });

    it('DELETE /verification/request with no pending returns 404', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('Admin flow & cooldown', () => {
    let reqIdA: string;
    let reqIdB: string;

    it('creates requests for User A (creator) and User B (brand)', async () => {
      const rA = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
        payload: { category: 'creator', reason: validReason },
      });
      expect(rA.statusCode).toBe(201);
      reqIdA = rA.json().id;

      const rB = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { category: 'brand', reason: validReason },
      });
      expect(rB.statusCode).toBe(201);
      reqIdB = rB.json().id;
    });

    it('GET /admin/verification-requests returns pending and filters by category', async () => {
      const allPending = await app.inject({
        method: 'GET',
        url: '/admin/verification-requests?status=pending',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(allPending.statusCode).toBe(200);
      expect(allPending.json().data.every((r: any) => r.status === 'pending')).toBe(true);

      const brandOnly = await app.inject({
        method: 'GET',
        url: '/admin/verification-requests?status=pending&category=brand',
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(brandOnly.statusCode).toBe(200);
      expect(brandOnly.json().data.length).toBe(1);
      expect(brandOnly.json().data[0].userId).toBe(userB);
    });

    it('POST /admin/verification-requests/:id/approve verifies profile and updates request', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/verification-requests/${reqIdA}/approve`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().verified).toBe(true);
      expect(res.json().verificationCategory).toBe('creator');

      const statusRes = await app.inject({
        method: 'GET',
        url: '/verification/status',
        headers: { authorization: `Bearer ${tokenUserA}` },
      });
      expect(statusRes.json().verified).toBe(true);
      expect(statusRes.json().category).toBe('creator');
      expect(statusRes.json().verifiedAt).toBeTruthy();
    });

    it('POST /verification/request when already verified returns 400 already_verified', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserA}` },
        payload: { category: 'creator', reason: validReason },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('already_verified');
    });

    it('POST /admin/verification-requests/:id/approve on already-approved returns 409', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/verification-requests/${reqIdA}/approve`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('not_pending');
    });

    it('POST /admin/verification-requests/:id/reject stores reason and sets rejected status', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/verification-requests/${reqIdB}/reject`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Insufficient public proof of brand ownership.' },
      });
      expect(res.statusCode).toBe(204);

      const statusRes = await app.inject({
        method: 'GET',
        url: '/verification/status',
        headers: { authorization: `Bearer ${tokenUserB}` },
      });
      expect(statusRes.json().lastRejection).toMatchObject({
        reason: 'Insufficient public proof of brand ownership.',
      });
      expect(statusRes.json().lastRejection.canRetryAt).toBeTruthy();
    });

    it('POST /admin/verification-requests/:id/reject on already-rejected returns 409', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/verification-requests/${reqIdB}/reject`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
        payload: { reason: 'Duplicate rejection attempt check.' },
      });
      expect(res.statusCode).toBe(409);
    });

    it('POST /verification/request within 30 days of rejection returns 429 cooldown_active', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { category: 'brand', reason: validReason },
      });
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('cooldown_active');
      expect(res.json().retryAfterDays).toBeGreaterThan(0);
    });

    it('POST /verification/request after 30 days of rejection returns 201', async () => {
      const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      await db.collection('verification_requests').updateMany(
        { userId: userB, status: 'rejected' },
        { $set: { reviewedAt: oldDate } }
      );
      const res = await app.inject({
        method: 'POST',
        url: '/verification/request',
        headers: { authorization: `Bearer ${tokenUserB}` },
        payload: { category: 'brand', reason: validReason },
      });
      expect(res.statusCode).toBe(201);
    });

    it('DELETE /admin/users/:userId/verified clears verified status', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/admin/users/${userC}/verified`,
        headers: { authorization: `Bearer ${tokenAdmin}` },
      });
      expect(res.statusCode).toBe(204);
      const profile = await db.collection('profiles').findOne({ userId: userC });
      expect(profile?.verified).toBe(false);
      expect(profile?.verifiedAt).toBeNull();
      expect(profile?.verificationCategory).toBeNull();
    });
  });

  describe('Propagation across endpoints', () => {
    it('GET /users/:userId includes verified: true for verified user', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userA}`,
        headers: { authorization: `Bearer ${tokenUserB}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().verified).toBe(true);
    });

    it('GET /users/search includes verified field', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/users/search?q=creator_alpha',
        headers: { authorization: `Bearer ${tokenUserB}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().users[0].verified).toBe(true);
    });

    it('GET /feed post author includes verified: true', async () => {
      await db.collection('follows').insertOne({
        followerId: userB,
        followingId: userA,
        createdAt: new Date(),
      });
      await db.collection('posts').insertOne({
        authorId: userA,
        body: 'Verified creator post',
        imageKey: null,
        imageUrl: null,
        mentions: [],
        hashtags: [],
        likeCount: 0,
        commentCount: 0,
        deleted: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/feed',
        headers: { authorization: `Bearer ${tokenUserB}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data[0].author.verified).toBe(true);
    });
  });
});
