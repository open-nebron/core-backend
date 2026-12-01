import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { jwksService } from '../../src/auth/jwks.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

describe('Private Accounts & Follow Requests (B2-1)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userC = crypto.randomUUID();
  const userPublic = crypto.randomUUID();

  let tokenA: string;
  let tokenB: string;
  let tokenC: string;
  let tokenPublic: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_b2_1_follow_requests_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenA = await createMockAccessToken({ sub: userA, email: 'a@nebron.io' });
    tokenB = await createMockAccessToken({ sub: userB, email: 'b@nebron.io' });
    tokenC = await createMockAccessToken({ sub: userC, email: 'c@nebron.io' });
    tokenPublic = await createMockAccessToken({ sub: userPublic, email: 'pub@nebron.io' });

    const now = new Date();
    const base = {
      dateOfBirth: null,
      about: null,
      bio: null,
      language: 'en',
      theme: 'system' as const,
      privacy: mongoDb.DEFAULT_PRIVACY,
      avatarKey: null,
      bannerKey: null,
      followerCount: 0,
      followingCount: 0,
      postCount: 0,
      verified: false,
      verifiedAt: null,
      verifiedBy: null,
      verificationCategory: null,
      isPrivate: false,
      createdAt: now,
      updatedAt: now,
    };

    await db.collection('profiles').insertMany([
      { ...base, userId: userA, username: 'priv_a', name: 'Private A' },
      { ...base, userId: userB, username: 'req_b', name: 'Requester B' },
      { ...base, userId: userC, username: 'req_c', name: 'Requester C' },
      { ...base, userId: userPublic, username: 'pub_user', name: 'Public User' },
    ]);

    app = await buildApp();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.dropDatabase();
    if (client) await client.close();
  });

  describe('Toggle privacy (PATCH /me)', () => {
    it('PATCH /me with isPrivate=true updates profile', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { isPrivate: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().isPrivate).toBe(true);
    });

    it('PATCH /me false->true keeps existing followers unchanged', async () => {
      // C follows public userPublic first
      const fRes = await app.inject({
        method: 'POST',
        url: `/users/${userPublic}/follow`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(fRes.statusCode).toBe(204);

      const privRes = await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenPublic}` },
        payload: { isPrivate: true },
      });
      expect(privRes.statusCode).toBe(200);

      const statusRes = await app.inject({
        method: 'GET',
        url: `/users/${userPublic}/follow-status`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().isFollowing).toBe(true);
    });

    it('PATCH /me true->false with no pending requests succeeds', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenPublic}` },
        payload: { isPrivate: false },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().isPrivate).toBe(false);
    });
  });

  describe('Follow flow (private vs public)', () => {
    it('follow public target returns 204 and creates no request', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/${userPublic}/follow`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(204);
      const reqCount = await db.collection('follow_requests').countDocuments({ targetId: userPublic });
      expect(reqCount).toBe(0);
    });

    it('follow private target returns 200 { status: requested } and creates request', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('requested');
      expect(typeof body.requestId).toBe('string');
    });

    it('follow private target twice returns 409 request_pending', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('request_pending');
    });

    it('follow private target when already following returns 204 idempotently', async () => {
      // C already follows userPublic; make userPublic private and follow again
      await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenPublic}` },
        payload: { isPrivate: true },
      });
      const res = await app.inject({
        method: 'POST',
        url: `/users/${userPublic}/follow`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(res.statusCode).toBe(204);
      await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenPublic}` },
        payload: { isPrivate: false },
      });
    });

    it('rejects self-follow with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('Follow status & list endpoints', () => {
    it('follow-status returns pending state for B -> A', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/users/${userA}/follow-status`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.isFollowing).toBe(false);
      expect(body.isPrivate).toBe(true);
      expect(body.hasPendingRequest).toBe(true);
      expect(typeof body.pendingRequestId).toBe('string');
    });

    it('GET /users/me/follow-requests returns incoming pending requests for A', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/users/me/follow-requests',
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].requester.userId).toBe(userB);
    });

    it('GET /users/me/follow-requests/sent returns outgoing pending requests for B', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/users/me/follow-requests/sent',
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].target.userId).toBe(userA);
    });
  });

  describe('Approve flow', () => {
    let requestIdBtoA: string;

    beforeAll(async () => {
      const listRes = await app.inject({
        method: 'GET',
        url: '/users/me/follow-requests',
        headers: { authorization: `Bearer ${tokenA}` },
      });
      requestIdBtoA = listRes.json().data[0].id;
    });

    it('rejects approving another user request with 403 not_request_target', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${requestIdBtoA}/approve`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('not_request_target');
    });

    it('rejects requester approving own outgoing request with 403', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${requestIdBtoA}/approve`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 404 for non-existent request on approve', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/users/me/follow-requests/000000000000000000000000/approve',
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(res.statusCode).toBe(404);
    });

    it('target approves pending request -> follow created, counters updated, request deleted', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${requestIdBtoA}/approve`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(res.statusCode).toBe(204);

      const statusRes = await app.inject({
        method: 'GET',
        url: `/users/${userA}/follow-status`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(statusRes.json().isFollowing).toBe(true);
      expect(statusRes.json().hasPendingRequest).toBe(false);

      const incomingAfter = await app.inject({
        method: 'GET',
        url: '/users/me/follow-requests',
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(incomingAfter.json().data).toHaveLength(0);

      const profileA = await db.collection('profiles').findOne({ userId: userA });
      expect(profileA?.followerCount).toBe(1);
    });
  });

  describe('Cancel & Withdraw flows + going public auto-accept', () => {
    it('target cancels pending request -> deleted, no follow created, requester can retry', async () => {
      const reqRes = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(reqRes.statusCode).toBe(200);
      const reqId = reqRes.json().requestId;

      const otherCancel = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${reqId}/cancel`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(otherCancel.statusCode).toBe(403);

      const cancelRes = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${reqId}/cancel`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(cancelRes.statusCode).toBe(204);

      const notFoundCancel = await app.inject({
        method: 'POST',
        url: `/users/me/follow-requests/${reqId}/cancel`,
        headers: { authorization: `Bearer ${tokenA}` },
      });
      expect(notFoundCancel.statusCode).toBe(404);

      // Immediate retry allowed in Model B
      const retryRes = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(retryRes.statusCode).toBe(200);
    });

    it('requester withdraws own request; non-owner gets 403', async () => {
      const sentRes = await app.inject({
        method: 'GET',
        url: '/users/me/follow-requests/sent',
        headers: { authorization: `Bearer ${tokenC}` },
      });
      const reqId = sentRes.json().data[0].id;

      const nonOwner = await app.inject({
        method: 'DELETE',
        url: `/users/me/follow-requests/${reqId}`,
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(nonOwner.statusCode).toBe(403);
      expect(nonOwner.json().error.code).toBe('not_request_owner');

      const withdrawRes = await app.inject({
        method: 'DELETE',
        url: `/users/me/follow-requests/${reqId}`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(withdrawRes.statusCode).toBe(204);
    });

    it('PATCH /me true->false auto-accepts all pending requests into follows', async () => {
      // C sends request to A while A is private
      const reqRes = await app.inject({
        method: 'POST',
        url: `/users/${userA}/follow`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(reqRes.statusCode).toBe(200);

      // A goes public
      const pubRes = await app.inject({
        method: 'PATCH',
        url: '/me',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { isPrivate: false },
      });
      expect(pubRes.statusCode).toBe(200);
      expect(pubRes.json().isPrivate).toBe(false);

      const statusRes = await app.inject({
        method: 'GET',
        url: `/users/${userA}/follow-status`,
        headers: { authorization: `Bearer ${tokenC}` },
      });
      expect(statusRes.json().isFollowing).toBe(true);
      expect(statusRes.json().hasPendingRequest).toBe(false);
    });
  });
});
