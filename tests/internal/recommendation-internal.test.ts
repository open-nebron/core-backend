import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import * as mongoDb from '../../src/db/mongo.js';
import { env } from '../../src/config/env.js';

describe('Internal Recommendation Endpoints (B3-2)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let dbName: string;

  const userViewer = `usr_int_v_${crypto.randomUUID().slice(0, 8)}`;
  const userFollowPublic = `usr_int_fp_${crypto.randomUUID().slice(0, 8)}`;
  const userFollowPrivate = `usr_int_fpr_${crypto.randomUUID().slice(0, 8)}`;
  const userBlocked = `usr_int_bl_${crypto.randomUUID().slice(0, 8)}`;
  const userPublicOther = `usr_int_pub_${crypto.randomUUID().slice(0, 8)}`;
  const userPrivateOther = `usr_int_priv_${crypto.randomUUID().slice(0, 8)}`;

  const postIdPublic = new ObjectId();
  const postIdPrivate = new ObjectId();
  const postIdDeleted = new ObjectId();
  const reelIdPublic = new ObjectId();

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_internal_b3_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    const now = new Date();
    await mongoDb.getProfilesCollection(db).insertMany([
      {
        userId: userViewer,
        username: 'int_viewer',
        name: 'Viewer',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 1,
        followingCount: 2,
        verified: false,
        isPrivate: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userFollowPublic,
        username: 'int_follow_pub',
        name: 'Follow Pub',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 10,
        followingCount: 1,
        verified: true,
        isPrivate: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userFollowPrivate,
        username: 'int_follow_priv',
        name: 'Follow Priv',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 3,
        followingCount: 1,
        verified: false,
        isPrivate: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userBlocked,
        username: 'int_blocked',
        name: 'Blocked User',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 2,
        followingCount: 0,
        verified: false,
        isPrivate: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userPublicOther,
        username: 'int_pub_other',
        name: 'Public Other',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 50,
        followingCount: 0,
        verified: false,
        isPrivate: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        userId: userPrivateOther,
        username: 'int_priv_other',
        name: 'Private Other',
        dateOfBirth: null,
        about: null,
        bio: null,
        language: 'en',
        theme: 'light',
        avatarKey: null,
        bannerKey: null,
        followerCount: 99,
        followingCount: 0,
        verified: false,
        isPrivate: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await mongoDb.getFollowsCollection(db).insertMany([
      { followerId: userViewer, followingId: userFollowPublic, createdAt: now },
      { followerId: userViewer, followingId: userFollowPrivate, createdAt: now },
      { followerId: userFollowPublic, followingId: userPublicOther, createdAt: now },
    ]);

    await db.collection('relationships').insertOne({
      fromUserId: userBlocked,
      toUserId: userViewer,
      blocked: true,
      muteCalls: false,
      muteMessages: false,
      muteUntil: null,
      updatedAt: now,
    });

    await mongoDb.getPostsCollection(db).insertMany([
      {
        _id: postIdPublic,
        authorId: userPublicOther,
        body: 'Trending public post #ai',
        imageKey: null,
        imageUrl: null,
        mentions: [],
        hashtags: ['ai'],
        likeCount: 25,
        commentCount: 4,
        saveCount: 2,
        shareCount: 1,
        deleted: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: postIdPrivate,
        authorId: userPrivateOther,
        body: 'Private user post #secret',
        imageKey: null,
        imageUrl: null,
        mentions: [],
        hashtags: ['secret'],
        likeCount: 100,
        commentCount: 20,
        saveCount: 10,
        shareCount: 5,
        deleted: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: postIdDeleted,
        authorId: userPublicOther,
        body: 'Deleted post',
        imageKey: null,
        imageUrl: null,
        mentions: [],
        hashtags: [],
        likeCount: 1,
        commentCount: 0,
        deleted: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await mongoDb.getReelsCollection(db).insertOne({
      _id: reelIdPublic,
      authorId: userFollowPublic,
      caption: 'Trending reel #music',
      videoKey: 'reels/test.mp4',
      videoUrl: 'https://media.nebron.com/reels/test.mp4',
      thumbnailKey: null,
      thumbnailUrl: null,
      duration: 15,
      viewCount: 100,
      likeCount: 15,
      commentCount: 2,
      saveCount: 1,
      shareCount: 1,
      deleted: false,
      createdAt: now,
      updatedAt: now,
    });

    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    await db.dropDatabase();
    await mongoDb.closeMongo();
  });

  it('rejects requests without valid INTERNAL_TOKEN with 401', async () => {
    const noTokenRes = await app.inject({
      method: 'POST',
      url: '/internal/users/following-ids',
      payload: { userId: userViewer },
    });
    expect(noTokenRes.statusCode).toBe(401);

    const badTokenRes = await app.inject({
      method: 'POST',
      url: '/internal/users/following-ids',
      headers: { 'x-internal-token': 'wrong-token' },
      payload: { userId: userViewer },
    });
    expect(badTokenRes.statusCode).toBe(401);
  });

  it('POST /internal/users/following-ids returns followed userIds', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/users/following-ids',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { userId: userViewer },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.followingIds).toContain(userFollowPublic);
    expect(body.followingIds).toContain(userFollowPrivate);
    expect(body.followingIds).toHaveLength(2);
  });

  it('POST /internal/users/blocked-ids returns bidirectional blocked userIds', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/users/blocked-ids',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { userId: userViewer },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().blockedIds).toEqual([userBlocked]);
  });

  it('POST /internal/content/batch returns posts and reels with isPrivate and omits deleted', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/content/batch',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: {
        postIds: [postIdPublic.toString(), postIdPrivate.toString(), postIdDeleted.toString()],
        reelIds: [reelIdPublic.toString()],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.posts).toHaveLength(2);
    const pub = body.posts.find((p: any) => p.postId === postIdPublic.toString());
    const priv = body.posts.find((p: any) => p.postId === postIdPrivate.toString());
    expect(pub.isPrivate).toBe(false);
    expect(priv.isPrivate).toBe(true);
    expect(body.reels).toHaveLength(1);
    expect(body.reels[0].hashtags).toContain('music');
  });

  it('POST /internal/users/batch returns user profile summaries', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/users/batch',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { userIds: [userFollowPublic, userPrivateOther] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.users).toHaveLength(2);
    const verifiedUser = body.users.find((u: any) => u.userId === userFollowPublic);
    expect(verifiedUser.verified).toBe(true);
    expect(verifiedUser.followerCount).toBe(10);
  });

  it('POST /internal/trending excludes private accounts and excludeAuthorIds', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/trending',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      payload: { limit: 20, excludeAuthorIds: [userViewer] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    const authorIds = body.posts.map((p: any) => p.authorId);
    expect(authorIds).toContain(userPublicOther);
    expect(authorIds).not.toContain(userPrivateOther);
  });
});
