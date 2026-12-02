import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db, MongoClient } from 'mongodb';
import { buildApp } from '../../src/app.js';
import { jwksService } from '../../src/auth/jwks.js';
import { env } from '../../src/config/env.js';
import * as mongoDb from '../../src/db/mongo.js';
import * as redisDb from '../../src/db/redis.js';
import { hashContactIdentifier } from '../../src/modules/contacts/contacts.service.js';
import { getOrCreateTestAuthKeys, createMockAccessToken } from '../mocks/jwt.mock.js';

function buildCsvMultipartPayload(csvContent: string, filename = 'contacts.csv') {
  const boundary = `----nebronTestBoundary${crypto.randomBytes(6).toString('hex')}`;
  const payload =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: text/csv\r\n\r\n` +
    `${csvContent}\r\n` +
    `--${boundary}--\r\n`;

  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(payload, 'utf8'),
  };
}

describe('Contact Sync & Invites (V6-4)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userCaller = crypto.randomUUID();
  const userFriend1 = crypto.randomUUID();
  const userFriend2 = crypto.randomUUID();
  const userBlocked = crypto.randomUUID();
  const userNewSignup = crypto.randomUUID();

  let tokenCaller: string;
  let tokenNewSignup: string;

  const origResendKey = env.RESEND_API_KEY;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_v6_4_contacts_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    await redisDb.getRedisClient().ping();

    const { jwks } = await getOrCreateTestAuthKeys();
    jwksService.setLocalJwks(jwks);

    tokenCaller = await createMockAccessToken({ sub: userCaller, email: 'caller@nebron.io' });
    tokenNewSignup = await createMockAccessToken({ sub: userNewSignup, email: 'newuser@nebron.io' });

    const now = new Date();
    const baseProfile = {
      dateOfBirth: null,
      about: null,
      bio: null,
      language: 'en',
      theme: 'system' as const,
      avatarKey: null,
      bannerKey: null,
      createdAt: now,
      updatedAt: now,
    };

    await mongoDb.getProfilesCollection().insertMany([
      { ...baseProfile, userId: userCaller, username: 'caller', name: 'Caller', email: 'caller@nebron.io' },
      {
        ...baseProfile,
        userId: userFriend1,
        username: 'friend_one',
        name: 'Friend One',
        verified: true,
        phone_hash: hashContactIdentifier('+15551112222'),
      },
      { ...baseProfile, userId: userFriend2, username: 'friend_two', name: 'Friend Two', verified: false },
      { ...baseProfile, userId: userBlocked, username: 'blocked_user', name: 'Blocked User' },
      { ...baseProfile, userId: userNewSignup, username: 'new_signup', name: 'New User' },
    ] as any);

    await db.collection('relationships').insertOne({
      fromUserId: userCaller,
      toUserId: userBlocked,
      blocked: true,
      createdAt: now,
      updatedAt: now,
    });

    app = await buildApp();
    await app.ready();
  });

  beforeEach(async () => {
    env.RESEND_API_KEY = 're_test_key';
    const redis = redisDb.getRedisClient();
    const keys = await redis.keys('ratelimit:*');
    if (keys.length > 0) await redis.del(...keys);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    env.RESEND_API_KEY = origResendKey;
    vi.restoreAllMocks();
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
    await client.close().catch(() => {});
  });

  it('1. Parses CSV, hashes contacts, matches auth-service + phone users, excludes blocked, and stores zero plaintext emails', async () => {
    const knownEmailHash = hashContactIdentifier('friend2@example.com');
    const blockedEmailHash = hashContactIdentifier('blocked@example.com');
    let sentHashesToAuth: string[] = [];

    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/internal/users/by-email-hash')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        sentHashesToAuth = parsed.hashes || [];
        const users: Array<{ userId: string; emailHash: string }> = [];
        if (sentHashesToAuth.includes(knownEmailHash)) {
          users.push({ userId: userFriend2, emailHash: knownEmailHash });
        }
        if (sentHashesToAuth.includes(blockedEmailHash)) {
          users.push({ userId: userBlocked, emailHash: blockedEmailHash });
        }
        return new Response(JSON.stringify({ users }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    const csv = [
      'Name,Email,Phone',
      'Friend One,unregistered1@example.com,(555) 111-2222', // matched by phone + unmatched email? wait: '+15551112222' vs '5551112222'
      'Friend Phone,+1-555-111-2222', // test E.164 normalization below cleanly
      'Friend Two,FRIEND2@Example.com,',
      'Blocked Person,blocked@example.com,',
      'Unmatched Pal,stranger@example.com,+19998887777',
    ].join('\n');

    const cleanCsv = [
      'Name,Email,Phone',
      'Phone Friend,,+1 (555) 111-2222',
      'Email Friend,  FRIEND2@Example.com ,',
      'Blocked Person,blocked@example.com,',
      'Unmatched Pal,stranger@example.com,+19998887777',
    ].join('\n');

    const mp = buildCsvMultipartPayload(cleanCsv);
    const res = await app.inject({
      method: 'POST',
      url: '/contacts/upload',
      headers: {
        Authorization: `Bearer ${tokenCaller}`,
        ...mp.headers,
      },
      payload: mp.payload,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.totalParsed).toBe(4);
    expect(sentHashesToAuth).not.toContain('friend2@example.com');
    expect(sentHashesToAuth).toContain(knownEmailHash);

    const matchedIds = body.matched.map((m: any) => m.userId);
    expect(matchedIds).toContain(userFriend1);
    expect(matchedIds).toContain(userFriend2);
    expect(matchedIds).not.toContain(userBlocked);

    expect(body.unmatchedEmails).toEqual(['stranger@example.com']);

    // Verify no plaintext email stored in contacts_uploads DB collection
    const uploadDocs = await mongoDb.getContactsUploadsCollection().find({ userId: userCaller }).toArray();
    expect(uploadDocs).toHaveLength(1);
    expect(JSON.stringify(uploadDocs[0])).not.toContain('stranger@example.com');
    expect(JSON.stringify(uploadDocs[0])).not.toContain('friend2@example.com');
  });

  it('2. Rejects >5000 contacts (400) and invalid CSVs (400)', async () => {
    const manyRows = ['name,email,phone'];
    for (let i = 0; i < 5001; i++) {
      manyRows.push(`User ${i},user${i}@example.com,`);
    }
    const overLimitMp = buildCsvMultipartPayload(manyRows.join('\n'));
    const overRes = await app.inject({
      method: 'POST',
      url: '/contacts/upload',
      headers: { Authorization: `Bearer ${tokenCaller}`, ...overLimitMp.headers },
      payload: overLimitMp.payload,
    });
    expect(overRes.statusCode).toBe(400);
    expect(overRes.json().error.code).toBe('too_many_contacts');

    const invalidMp = buildCsvMultipartPayload('foo,bar\n1,2\n');
    const invalidRes = await app.inject({
      method: 'POST',
      url: '/contacts/upload',
      headers: { Authorization: `Bearer ${tokenCaller}`, ...invalidMp.headers },
      payload: invalidMp.payload,
    });
    expect(invalidRes.statusCode).toBe(400);
    expect(invalidRes.json().error.code).toBe('invalid_csv');
  });

  it('3. Sends Resend invites with encrypted email storage, unique codes, and accept links referral', async () => {
    const resendPayloads: any[] = [];
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      if (String(input) === 'https://api.resend.com/emails') {
        resendPayloads.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const inviteRes = await app.inject({
      method: 'POST',
      url: '/contacts/invite',
      headers: { Authorization: `Bearer ${tokenCaller}` },
      payload: { emails: ['newfriend@example.com', 'another@example.com'] },
    });

    expect(inviteRes.statusCode).toBe(200);
    const invBody = inviteRes.json();
    expect(invBody.sent).toBe(2);
    expect(invBody.failed).toEqual([]);
    expect(invBody.invites).toHaveLength(2);

    const code1 = invBody.invites[0].inviteCode;
    const code2 = invBody.invites[1].inviteCode;
    expect(code1).toHaveLength(16);
    expect(code2).toHaveLength(16);
    expect(code1).not.toBe(code2);

    expect(resendPayloads).toHaveLength(2);
    expect(resendPayloads[0].to).toEqual(['newfriend@example.com']);
    expect(resendPayloads[0].text).toContain(`/register?invite=${code1}`);

    // Verify invites DB doc stores SHA-256 hash + encrypted emailPlain (NOT plaintext email)
    const rawDoc = await mongoDb.getInvitesCollection().findOne({ inviteCode: code1 });
    expect(rawDoc).not.toBeNull();
    expect(rawDoc?.email).toBe(hashContactIdentifier('newfriend@example.com'));
    expect(rawDoc?.emailPlain).not.toContain('newfriend@example.com');

    // Accept invite as new user
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/invites/accept/${code1}`,
      headers: { Authorization: `Bearer ${tokenNewSignup}` },
    });
    expect(acceptRes.statusCode).toBe(204);

    // Referral record created and invite status updated to 'accepted'
    const referral = await mongoDb.getReferralsCollection().findOne({ inviteeId: userNewSignup });
    expect(referral?.inviterId).toBe(userCaller);
    expect(referral?.inviteCode).toBe(code1);

    const listRes = await app.inject({
      method: 'GET',
      url: '/contacts/invites',
      headers: { Authorization: `Bearer ${tokenCaller}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listed1 = listRes.json().invites.find((i: any) => i.inviteCode === code1);
    expect(listed1.status).toBe('accepted');
    expect(listed1.email).toBe('newfriend@example.com');
  });

  it('4. Enforces rate limits on /contacts/upload (3/hr) and /contacts/invite (20/day)', async () => {
    vi.stubGlobal('fetch', async (input: string | URL) => {
      if (String(input).includes('/internal/users/by-email-hash')) {
        return new Response(JSON.stringify({ users: [] }), { status: 200 });
      }
      if (String(input) === 'https://api.resend.com/emails') {
        return new Response(JSON.stringify({ id: 'email_rl' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const csv = 'name,email\nTest,rl@example.com';
    for (let i = 0; i < 3; i++) {
      const mp = buildCsvMultipartPayload(csv);
      const ok = await app.inject({
        method: 'POST',
        url: '/contacts/upload',
        headers: { Authorization: `Bearer ${tokenCaller}`, ...mp.headers },
        payload: mp.payload,
      });
      expect(ok.statusCode).toBe(200);
    }

    const mp4 = buildCsvMultipartPayload(csv);
    const limitedUpload = await app.inject({
      method: 'POST',
      url: '/contacts/upload',
      headers: { Authorization: `Bearer ${tokenCaller}`, ...mp4.headers },
      payload: mp4.payload,
    });
    expect(limitedUpload.statusCode).toBe(429);

    for (let i = 0; i < 20; i++) {
      const okInv = await app.inject({
        method: 'POST',
        url: '/contacts/invite',
        headers: { Authorization: `Bearer ${tokenNewSignup}` },
        payload: { emails: [`invite${i}@example.com`] },
      });
      expect(okInv.statusCode).toBe(200);
    }

    const limitedInvite = await app.inject({
      method: 'POST',
      url: '/contacts/invite',
      headers: { Authorization: `Bearer ${tokenNewSignup}` },
      payload: { emails: ['invite21@example.com'] },
    });
    expect(limitedInvite.statusCode).toBe(429);
  });
});
