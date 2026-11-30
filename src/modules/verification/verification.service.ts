import { ObjectId, type Db } from 'mongodb';
import { env } from '../../config/env.js';
import {
  getPostsCollection,
  getProfilesCollection,
  getVerificationRequestsCollection,
  type ProfileDocument,
  type VerificationCategory,
  type VerificationRequestDocument,
} from '../../db/mongo.js';
import { computePublicUrl } from '../../lib/r2.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../utils/errors.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../events/publisher.js';
import { formatProfileResponse, type ProfileResponse } from '../profiles/profile.service.js';

const COOLDOWN_DAYS = 30;
const COOLDOWN_MS = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

export class VerificationCooldownError extends AppError {
  public readonly retryAfterDays: number;

  constructor(retryAfterDays: number) {
    super(
      429,
      'cooldown_active',
      `Previous verification request was rejected. You can reapply in ${retryAfterDays} day(s).`
    );
    this.retryAfterDays = retryAfterDays;
  }
}

export interface VerificationServiceDeps {
  db?: Db;
  publisher?: RedisStreamsEventPublisher;
  resendApiKey?: string;
  adminEmail?: string;
}

export class VerificationService {
  private readonly customDb?: Db;
  private readonly publisher: RedisStreamsEventPublisher;
  private readonly resendApiKey?: string;
  private readonly adminEmail?: string;

  constructor(deps: VerificationServiceDeps = {}) {
    this.customDb = deps.db;
    this.publisher = deps.publisher ?? defaultEventPublisher;
    this.resendApiKey = deps.resendApiKey;
    this.adminEmail = deps.adminEmail;
  }

  private async sendBestEffortEmail(to: string | null | undefined, subject: string, text: string): Promise<void> {
    if (!to) return;
    const apiKey = this.resendApiKey !== undefined ? this.resendApiKey : env.RESEND_API_KEY;
    if (!apiKey || !apiKey.trim()) {
      console.warn(`[Verification] RESEND_API_KEY not configured; skipping email "${subject}" to ${to}`);
      return;
    }

    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Nebron Verification <noreply@nebron.com>',
          to: [to],
          subject,
          text,
        }),
      });
      if (!res.ok) {
        console.warn(`[Verification] Resend returned HTTP ${res.status} for ${to}`);
      }
    } catch (err) {
      console.warn('[Verification] Failed to send email via Resend:', err);
    }
  }

  private async safePublish(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.warn('[Verification] Failed to publish event:', err);
    }
  }

  async requestVerification(
    userId: string,
    input: {
      category: VerificationCategory;
      reason: string;
      documentUrl?: string | null;
    }
  ): Promise<{ id: string; status: 'pending'; createdAt: string }> {
    const profiles = getProfilesCollection(this.customDb);
    const requests = getVerificationRequestsCollection(this.customDb);

    const profile = await profiles.findOne({ userId });
    if (!profile) {
      throw new NotFoundError('Profile not found', 'profile_not_found');
    }

    if (profile.verified) {
      throw new BadRequestError('Account is already verified', 'already_verified');
    }

    const pending = await requests.findOne({ userId, status: 'pending' });
    if (pending) {
      throw new ConflictError('A verification request is already pending', 'request_pending');
    }

    const latestRejected = await requests.findOne(
      { userId, status: 'rejected' },
      { sort: { reviewedAt: -1, createdAt: -1 } }
    );

    if (latestRejected && latestRejected.reviewedAt) {
      const elapsedMs = Date.now() - latestRejected.reviewedAt.getTime();
      if (elapsedMs < COOLDOWN_MS) {
        const retryAfterDays = Math.max(1, Math.ceil((COOLDOWN_MS - elapsedMs) / (24 * 60 * 60 * 1000)));
        throw new VerificationCooldownError(retryAfterDays);
      }
    }

    const now = new Date();
    const doc: VerificationRequestDocument = {
      userId,
      category: input.category,
      reason: input.reason,
      documentUrl: input.documentUrl ?? null,
      status: 'pending',
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: null,
      createdAt: now,
    };

    const insertRes = await requests.insertOne(doc);
    const requestId = insertRes.insertedId.toString();

    await this.safePublish(() =>
      this.publisher.publishVerificationRequested({
        requestId,
        userId,
        category: input.category,
        at: now.toISOString(),
      })
    );

    await this.sendBestEffortEmail(
      this.adminEmail ?? 'admin@nebron.com',
      `New verification request from @${profile.username}`,
      `User ${profile.username} (${userId}) requested verification in category "${input.category}".\nReason: ${input.reason}`
    );

    return {
      id: requestId,
      status: 'pending',
      createdAt: now.toISOString(),
    };
  }

  async getStatus(userId: string): Promise<{
    verified: boolean;
    category: string | null;
    verifiedAt: string | null;
    pendingRequest: { id: string; category: VerificationCategory; createdAt: string } | null;
    lastRejection: { reason: string; reviewedAt: string; canRetryAt: string } | null;
  }> {
    const profiles = getProfilesCollection(this.customDb);
    const requests = getVerificationRequestsCollection(this.customDb);

    const [profile, pending, latestRejected] = await Promise.all([
      profiles.findOne({ userId }),
      requests.findOne({ userId, status: 'pending' }),
      requests.findOne({ userId, status: 'rejected' }, { sort: { reviewedAt: -1, createdAt: -1 } }),
    ]);

    if (!profile) {
      throw new NotFoundError('Profile not found', 'profile_not_found');
    }

    let lastRejection: { reason: string; reviewedAt: string; canRetryAt: string } | null = null;
    if (latestRejected && latestRejected.reviewedAt && latestRejected.rejectionReason) {
      lastRejection = {
        reason: latestRejected.rejectionReason,
        reviewedAt: latestRejected.reviewedAt.toISOString(),
        canRetryAt: new Date(latestRejected.reviewedAt.getTime() + COOLDOWN_MS).toISOString(),
      };
    }

    return {
      verified: Boolean(profile.verified),
      category: profile.verificationCategory ?? null,
      verifiedAt: profile.verifiedAt ? profile.verifiedAt.toISOString() : null,
      pendingRequest: pending
        ? {
            id: pending._id.toString(),
            category: pending.category,
            createdAt: pending.createdAt.toISOString(),
          }
        : null,
      lastRejection,
    };
  }

  async cancelPendingRequest(userId: string): Promise<void> {
    const requests = getVerificationRequestsCollection(this.customDb);
    const pending = await requests.findOneAndDelete({ userId, status: 'pending' });
    if (!pending) {
      throw new NotFoundError('No pending verification request found', 'not_found');
    }

    const now = new Date();
    await this.safePublish(() =>
      this.publisher.publishVerificationCancelled({
        requestId: pending._id.toString(),
        userId,
        at: now.toISOString(),
      })
    );
  }

  async listAdminRequests(query: {
    status?: 'pending' | 'approved' | 'rejected' | 'all';
    limit?: number;
    before?: string;
    category?: VerificationCategory;
  }): Promise<{
    data: Array<{
      id: string;
      userId: string;
      category: VerificationCategory;
      reason: string;
      documentUrl: string | null;
      status: string;
      reviewedBy: string | null;
      reviewedAt: string | null;
      rejectionReason: string | null;
      createdAt: string;
      user: {
        userId: string;
        username: string;
        name: string | null;
        avatarUrl: string | null;
        verified: boolean;
        followerCount: number;
        createdAt: string;
      } | null;
    }>;
    hasMore: boolean;
  }> {
    const requests = getVerificationRequestsCollection(this.customDb);
    const profiles = getProfilesCollection(this.customDb);
    const limit = query.limit ?? 30;
    const filter: Record<string, any> = {};

    if (!query.status || query.status !== 'all') {
      filter.status = query.status ?? 'pending';
    }
    if (query.category) {
      filter.category = query.category;
    }
    if (query.before) {
      const beforeDate = new Date(query.before);
      if (!Number.isNaN(beforeDate.getTime())) {
        filter.createdAt = { $lt: beforeDate };
      }
    }

    const docs = await requests
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const slice = hasMore ? docs.slice(0, limit) : docs;
    const userIds = Array.from(new Set(slice.map((d) => d.userId)));

    const profileDocs =
      userIds.length > 0
        ? await profiles.find({ userId: { $in: userIds } }).toArray()
        : [];
    const profileMap = new Map<string, ProfileDocument>(profileDocs.map((p) => [p.userId, p]));

    const data = slice.map((d) => {
      const p = profileMap.get(d.userId);
      return {
        id: d._id.toString(),
        userId: d.userId,
        category: d.category,
        reason: d.reason,
        documentUrl: d.documentUrl ?? null,
        status: d.status,
        reviewedBy: d.reviewedBy ?? null,
        reviewedAt: d.reviewedAt ? d.reviewedAt.toISOString() : null,
        rejectionReason: d.rejectionReason ?? null,
        createdAt: d.createdAt.toISOString(),
        user: p
          ? {
              userId: p.userId,
              username: p.username,
              name: p.name ?? null,
              avatarUrl: computePublicUrl(p.avatarKey, p.updatedAt),
              verified: Boolean(p.verified),
              followerCount: p.followerCount ?? 0,
              createdAt: p.createdAt.toISOString(),
            }
          : null,
      };
    });

    return { data, hasMore };
  }

  async getAdminRequestDetail(requestId: string) {
    if (!ObjectId.isValid(requestId)) {
      throw new BadRequestError('Invalid verification request ID', 'invalid_id');
    }

    const requests = getVerificationRequestsCollection(this.customDb);
    const profiles = getProfilesCollection(this.customDb);
    const posts = getPostsCollection(this.customDb);

    const reqDoc = await requests.findOne({ _id: new ObjectId(requestId) });
    if (!reqDoc) {
      throw new NotFoundError('Verification request not found', 'not_found');
    }

    const [profileDoc, recentPosts] = await Promise.all([
      profiles.findOne({ userId: reqDoc.userId }),
      posts
        .find({ authorId: reqDoc.userId, deleted: false })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    ]);

    return {
      id: reqDoc._id.toString(),
      userId: reqDoc.userId,
      category: reqDoc.category,
      reason: reqDoc.reason,
      documentUrl: reqDoc.documentUrl ?? null,
      status: reqDoc.status,
      reviewedBy: reqDoc.reviewedBy ?? null,
      reviewedAt: reqDoc.reviewedAt ? reqDoc.reviewedAt.toISOString() : null,
      rejectionReason: reqDoc.rejectionReason ?? null,
      createdAt: reqDoc.createdAt.toISOString(),
      user: profileDoc ? formatProfileResponse(profileDoc) : null,
      recentPosts: recentPosts.map((p) => ({
        id: p._id.toString(),
        body: p.body,
        imageUrl: p.imageUrl ?? computePublicUrl(p.imageKey, p.updatedAt),
        likeCount: p.likeCount ?? 0,
        commentCount: p.commentCount ?? 0,
        createdAt: p.createdAt.toISOString(),
      })),
    };
  }

  async approveRequest(requestId: string, adminUserId: string): Promise<ProfileResponse> {
    if (!ObjectId.isValid(requestId)) {
      throw new BadRequestError('Invalid verification request ID', 'invalid_id');
    }

    const requests = getVerificationRequestsCollection(this.customDb);
    const profiles = getProfilesCollection(this.customDb);

    const reqDoc = await requests.findOne({ _id: new ObjectId(requestId) });
    if (!reqDoc) {
      throw new NotFoundError('Verification request not found', 'not_found');
    }
    if (reqDoc.status !== 'pending') {
      throw new ConflictError('Verification request is not pending', 'not_pending');
    }

    const now = new Date();
    const updatedProfile = await profiles.findOneAndUpdate(
      { userId: reqDoc.userId },
      {
        $set: {
          verified: true,
          verifiedAt: now,
          verifiedBy: adminUserId,
          verificationCategory: reqDoc.category,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );

    if (!updatedProfile) {
      throw new NotFoundError('Requester profile not found', 'profile_not_found');
    }

    await requests.updateOne(
      { _id: reqDoc._id },
      {
        $set: {
          status: 'approved',
          reviewedBy: adminUserId,
          reviewedAt: now,
        },
      }
    );

    await this.safePublish(() =>
      this.publisher.publishUserVerified({
        userId: reqDoc.userId,
        category: reqDoc.category,
        verifiedBy: adminUserId,
        at: now.toISOString(),
      })
    );

    await this.safePublish(() =>
      this.publisher.publishProfileUpdated({
        userId: updatedProfile.userId,
        username: updatedProfile.username,
        name: updatedProfile.name ?? null,
        avatarUrl: computePublicUrl(updatedProfile.avatarKey, updatedProfile.updatedAt),
        verified: true,
        updatedAt: now.toISOString(),
      })
    );

    await this.sendBestEffortEmail(
      updatedProfile.email,
      'Your Nebron account is now verified',
      `Congratulations @${updatedProfile.username}! Your verification request (${reqDoc.category}) has been approved.`
    );

    return formatProfileResponse(updatedProfile);
  }

  async rejectRequest(requestId: string, adminUserId: string, reason: string): Promise<void> {
    if (!ObjectId.isValid(requestId)) {
      throw new BadRequestError('Invalid verification request ID', 'invalid_id');
    }

    const requests = getVerificationRequestsCollection(this.customDb);
    const profiles = getProfilesCollection(this.customDb);

    const reqDoc = await requests.findOne({ _id: new ObjectId(requestId) });
    if (!reqDoc) {
      throw new NotFoundError('Verification request not found', 'not_found');
    }
    if (reqDoc.status !== 'pending') {
      throw new ConflictError('Verification request is not pending', 'not_pending');
    }

    const now = new Date();
    await requests.updateOne(
      { _id: reqDoc._id },
      {
        $set: {
          status: 'rejected',
          rejectionReason: reason,
          reviewedBy: adminUserId,
          reviewedAt: now,
        },
      }
    );

    const profile = await profiles.findOne({ userId: reqDoc.userId });

    await this.safePublish(() =>
      this.publisher.publishVerificationRejected({
        requestId: reqDoc._id.toString(),
        userId: reqDoc.userId,
        reason,
        at: now.toISOString(),
      })
    );

    await this.sendBestEffortEmail(
      profile?.email,
      'Update on your Nebron verification request',
      `Your verification request was not approved.\nReason: ${reason}\nYou may reapply after 30 days.`
    );
  }

  async unverifyUser(targetUserId: string, adminUserId: string): Promise<void> {
    const profiles = getProfilesCollection(this.customDb);
    const now = new Date();

    const updatedProfile = await profiles.findOneAndUpdate(
      { userId: targetUserId },
      {
        $set: {
          verified: false,
          verifiedAt: null,
          verifiedBy: null,
          verificationCategory: null,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );

    if (!updatedProfile) {
      throw new NotFoundError('Profile not found', 'profile_not_found');
    }

    await this.safePublish(() =>
      this.publisher.publishUserUnverified({
        userId: targetUserId,
        by: adminUserId,
        at: now.toISOString(),
      })
    );

    await this.safePublish(() =>
      this.publisher.publishProfileUpdated({
        userId: updatedProfile.userId,
        username: updatedProfile.username,
        name: updatedProfile.name ?? null,
        avatarUrl: computePublicUrl(updatedProfile.avatarKey, updatedProfile.updatedAt),
        verified: false,
        updatedAt: now.toISOString(),
      })
    );

    await this.sendBestEffortEmail(
      updatedProfile.email,
      'Your Nebron verification badge was removed',
      `Verification status for @${updatedProfile.username} has been removed by an administrator.`
    );
  }
}

export const defaultVerificationService = new VerificationService();
