import { Redis } from 'ioredis';
import { getRedisClient } from '../../db/redis.js';
import type {
  CoreRelationshipBlocked,
  CoreRelationshipUnblocked,
  CoreRelationshipMuted,
  CoreRelationshipUnmuted,
  CoreReportCreated,
  CoreReportResolved,
  CoreUserBanned,
  CoreUserUnbanned,
  CoreProfileUpdated,
  CoreVerificationRequested,
  CoreVerificationCancelled,
  CoreUserVerified,
  CoreVerificationRejected,
  CoreUserUnverified,
  CoreHashtagFollowed,
  CoreHashtagUnfollowed,
  CoreHashtagBanned,
  CoreHashtagUnbanned,
  CoreModerationQueued,
  CoreUserPrivacyChanged,
  CoreFollowRequestEventPayload,
  CoreLiveStarted,
  CoreLiveEnded,
  CoreLiveChat,
  CoreLiveViewerCount,
} from '@nebron/contracts';

export class RedisStreamsEventPublisher {
  private redis: Redis;
  private readonly streamKey: string;

  constructor(redis?: Redis, streamKey: string = 'nebron.events') {
    this.redis = redis ?? getRedisClient();
    this.streamKey = streamKey;
  }

  async publish(type: string, payload: unknown): Promise<void> {
    await this.redis.xadd(
      this.streamKey,
      '*',
      'type',
      type,
      'payload',
      JSON.stringify(payload)
    );
  }

  async publishRelationshipBlocked(payload: CoreRelationshipBlocked): Promise<void> {
    await this.publish('core.relationship.blocked', payload);
  }

  async publishRelationshipUnblocked(payload: CoreRelationshipUnblocked): Promise<void> {
    await this.publish('core.relationship.unblocked', payload);
  }

  async publishRelationshipMuted(payload: CoreRelationshipMuted): Promise<void> {
    await this.publish('core.relationship.muted', payload);
  }

  async publishRelationshipUnmuted(payload: CoreRelationshipUnmuted): Promise<void> {
    await this.publish('core.relationship.unmuted', payload);
  }

  async publishReportCreated(payload: CoreReportCreated): Promise<void> {
    await this.publish('core.report.created', payload);
  }

  async publishReportResolved(payload: CoreReportResolved): Promise<void> {
    await this.publish('core.report.resolved', payload);
  }

  async publishUserBanned(payload: CoreUserBanned): Promise<void> {
    await this.publish('core.user.banned', payload);
  }

  async publishUserUnbanned(payload: CoreUserUnbanned): Promise<void> {
    await this.publish('core.user.unbanned', payload);
  }

  async publishProfileUpdated(payload: CoreProfileUpdated): Promise<void> {
    await this.publish('core.profile.updated', payload);
  }

  async publishVerificationRequested(payload: CoreVerificationRequested): Promise<void> {
    await this.publish('core.verification.requested', payload);
  }

  async publishVerificationCancelled(payload: CoreVerificationCancelled): Promise<void> {
    await this.publish('core.verification.cancelled', payload);
  }

  async publishUserVerified(payload: CoreUserVerified): Promise<void> {
    await this.publish('core.user.verified', payload);
  }

  async publishVerificationRejected(payload: CoreVerificationRejected): Promise<void> {
    await this.publish('core.verification.rejected', payload);
  }

  async publishUserUnverified(payload: CoreUserUnverified): Promise<void> {
    await this.publish('core.user.unverified', payload);
  }

  async publishHashtagFollowed(payload: CoreHashtagFollowed): Promise<void> {
    await this.publish('core.hashtag.followed', payload);
  }

  async publishHashtagUnfollowed(payload: CoreHashtagUnfollowed): Promise<void> {
    await this.publish('core.hashtag.unfollowed', payload);
  }

  async publishHashtagBanned(payload: CoreHashtagBanned): Promise<void> {
    await this.publish('core.hashtag.banned', payload);
  }

  async publishHashtagUnbanned(payload: CoreHashtagUnbanned): Promise<void> {
    await this.publish('core.hashtag.unbanned', payload);
  }

  async publishModerationQueued(payload: CoreModerationQueued): Promise<void> {
    await this.publish('core.moderation.queued', payload);
  }

  async publishUserPrivacyChanged(payload: CoreUserPrivacyChanged): Promise<void> {
    await this.publish('core.user.privacy_changed', payload);
  }

  async publishFollowRequestCreated(payload: CoreFollowRequestEventPayload): Promise<void> {
    await this.publish('core.follow_request.created', payload);
  }

  async publishFollowRequestApproved(payload: CoreFollowRequestEventPayload): Promise<void> {
    await this.publish('core.follow_request.approved', payload);
  }

  async publishFollowRequestCancelled(payload: CoreFollowRequestEventPayload): Promise<void> {
    await this.publish('core.follow_request.cancelled', payload);
  }

  async publishFollowRequestWithdrawn(payload: CoreFollowRequestEventPayload): Promise<void> {
    await this.publish('core.follow_request.withdrawn', payload);
  }

  async publishToUserWs(userId: string, event: { type: string; payload: unknown }): Promise<void> {
    try {
      await this.redis.publish(`ws:user:${userId}`, JSON.stringify(event));
    } catch {
      // Best-effort WS delivery
    }
  }

  async publishLocationProfileUpdated(payload: {
    userId: string;
    lat?: number;
    lng?: number;
    city?: string | null;
    country?: string | null;
    visible: boolean;
    updatedAt: string;
  }): Promise<void> {
    await this.publish('core.location.profile_updated', payload);
  }

  async publishLocationLiveUpdated(payload: {
    shareId: string;
    conversationId: string | null;
    ownerId: string;
    lat: number;
    lng: number;
    accuracy: number;
    updatedAt: string;
    liveUntil: string;
  }): Promise<void> {
    await this.publish('core.location.live_updated', payload);
  }

  async publishLocationLiveStopped(payload: {
    shareId: string;
    conversationId: string | null;
    ownerId: string;
    revokedAt: string;
  }): Promise<void> {
    await this.publish('core.location.live_stopped', payload);
  }

  async publishLiveStarted(payload: CoreLiveStarted): Promise<void> {
    await this.publish('core.live.started', payload);
  }

  async publishLiveEnded(payload: CoreLiveEnded): Promise<void> {
    await this.publish('core.live.ended', payload);
  }

  async publishLiveChat(payload: CoreLiveChat): Promise<void> {
    await this.publish('core.live.chat', payload);
  }

  async publishLiveViewerCount(payload: CoreLiveViewerCount): Promise<void> {
    await this.publish('core.live.viewer_count', payload);
  }
}

export const defaultEventPublisher = new RedisStreamsEventPublisher();
