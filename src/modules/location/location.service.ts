import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  getFollowsCollection,
  getLocationSharesCollection,
  getProfileLocationsCollection,
  getProfilesCollection,
  type LocationShareDocument,
  type ProfileLocationDocument,
} from '../../db/mongo.js';
import { defaultEventPublisher, type RedisStreamsEventPublisher } from '../events/publisher.js';
import { getBlockedUserIds } from '../social/block-filter.js';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';

export const LIVE_DURATION_OPTIONS = [15, 60, 480] as const;
const LIVE_GET_GRACE_MS = 60_000;

export function roundCoordinate(val: number): number {
  return Math.round(val * 1000) / 1000;
}

export const profileLocationBodySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  city: z.string().trim().max(120).optional().nullable(),
  country: z.string().trim().max(120).optional().nullable(),
});

export const staticShareBodySchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  accuracy: z.coerce.number().min(0).max(100_000).default(50),
});

export const liveShareCreateBodySchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  accuracy: z.coerce.number().min(0).max(100_000).default(50),
  durationMinutes: z.coerce
    .number()
    .int()
    .refine((v): v is 15 | 60 | 480 => v === 15 || v === 60 || v === 480, {
      message: 'durationMinutes must be 15, 60, or 480',
    }),
});

export const liveShareUpdateBodySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  accuracy: z.coerce.number().min(0).max(100_000).default(50),
});

export interface ConversationMembershipCheck {
  isMember: boolean;
  canSend: boolean;
}

export interface ProfileLocationDTO {
  userId: string;
  lat: number;
  lng: number;
  city: string | null;
  country: string | null;
  visible: boolean;
  updatedAt: string;
}

export interface LocationShareDTO {
  shareId: string;
  ownerId: string;
  scope: 'profile' | 'conversation';
  conversationId: string | null;
  lat: number;
  lng: number;
  accuracy: number;
  isLive: boolean;
  liveUntil: string | null;
  messageId: string | null;
  revoked: boolean;
  createdAt: string;
  updatedAt: string;
}

export function formatLocationShare(doc: LocationShareDocument): LocationShareDTO {
  return {
    shareId: String(doc._id),
    ownerId: doc.ownerId,
    scope: doc.scope,
    conversationId: doc.conversationId ?? null,
    lat: roundCoordinate(doc.lat),
    lng: roundCoordinate(doc.lng),
    accuracy: doc.accuracy,
    isLive: doc.liveUntil !== null,
    liveUntil: doc.liveUntil instanceof Date ? doc.liveUntil.toISOString() : doc.liveUntil ?? null,
    messageId: doc.messageId ?? null,
    revoked: Boolean(doc.revoked),
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : String(doc.updatedAt),
  };
}

export class LocationService {
  constructor(
    private readonly deps: {
      publisher?: RedisStreamsEventPublisher;
      fetchImpl?: typeof globalThis.fetch;
    } = {}
  ) {}

  private get publisher(): RedisStreamsEventPublisher {
    return this.deps.publisher ?? defaultEventPublisher;
  }

  private get fetchFn(): typeof globalThis.fetch {
    return this.deps.fetchImpl ?? globalThis.fetch;
  }

  private async safePublish(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.warn('[Location] Event publish failed:', err);
    }
  }

  private async reverseGeocode(
    lat: number,
    lng: number
  ): Promise<{ city: string | null; country: string | null }> {
    const token = env.MAPBOX_ACCESS_TOKEN?.trim();
    if (!token || env.DECISION_MAP_PROVIDER !== 'mapbox') {
      return { city: null, country: null };
    }
    try {
      const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(
        String(lng)
      )},${encodeURIComponent(String(lat))}.json?types=place,country&limit=2&access_token=${encodeURIComponent(
        token
      )}`;
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return { city: null, country: null };
      const data = (await res.json()) as {
        features?: Array<{ place_type?: string[]; text?: string }>;
      };
      let city: string | null = null;
      let country: string | null = null;
      for (const f of data.features || []) {
        if (!city && f.place_type?.includes('place') && f.text) {
          city = f.text;
        }
        if (!country && f.place_type?.includes('country') && f.text) {
          country = f.text;
        }
      }
      return { city, country };
    } catch {
      return { city: null, country: null };
    }
  }

  private async checkConversationMembership(
    conversationId: string,
    userId: string
  ): Promise<ConversationMembershipCheck> {
    const chatBase = env.CHAT_SERVICE_URL.replace(/\/+$/, '');
    const res = await this.fetchFn(
      `${chatBase}/internal/conversations/${encodeURIComponent(conversationId)}/check-member`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': env.INTERNAL_TOKEN,
        },
        body: JSON.stringify({ userId }),
        signal: AbortSignal.timeout(3000),
      }
    );

    if (!res.ok) {
      return { isMember: false, canSend: false };
    }
    const body = (await res.json()) as Partial<ConversationMembershipCheck>;
    return {
      isMember: Boolean(body.isMember),
      canSend: Boolean(body.canSend),
    };
  }

  private async createChatLocationMessage(params: {
    conversationId: string;
    senderId: string;
    kind: 'location_static' | 'location_live';
    shareId: string;
  }): Promise<string> {
    const chatBase = env.CHAT_SERVICE_URL.replace(/\/+$/, '');
    const res = await this.fetchFn(
      `${chatBase}/internal/conversations/${encodeURIComponent(params.conversationId)}/location-message`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-token': env.INTERNAL_TOKEN,
        },
        body: JSON.stringify({
          senderId: params.senderId,
          kind: params.kind,
          body: JSON.stringify({ shareId: params.shareId }),
        }),
        signal: AbortSignal.timeout(3000),
      }
    );

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      throw new AppError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        errBody?.error?.code || 'chat_message_failed',
        errBody?.error?.message || `Failed creating chat location message (${res.status})`
      );
    }

    const payload = (await res.json()) as { data?: { id?: string } };
    return payload.data?.id || '';
  }

  async setProfileLocation(
    userId: string,
    input: { lat: number; lng: number; city?: string | null; country?: string | null }
  ): Promise<ProfileLocationDTO> {
    const lat = roundCoordinate(input.lat);
    const lng = roundCoordinate(input.lng);
    let city = input.city?.trim() || null;
    let country = input.country?.trim() || null;

    if (!city || !country) {
      const geo = await this.reverseGeocode(lat, lng);
      if (!city) city = geo.city;
      if (!country) country = geo.country;
    }

    const now = new Date();
    const col = getProfileLocationsCollection();
    await col.updateOne(
      { userId },
      {
        $set: {
          userId,
          lat,
          lng,
          city,
          country,
          visible: true,
          updatedAt: now,
        },
        $setOnInsert: {
          _id: new ObjectId(),
        },
      },
      { upsert: true }
    );

    await this.safePublish(() =>
      this.publisher.publishLocationProfileUpdated({
        userId,
        lat,
        lng,
        city,
        country,
        visible: true,
        updatedAt: now.toISOString(),
      })
    );

    return {
      userId,
      lat,
      lng,
      city,
      country,
      visible: true,
      updatedAt: now.toISOString(),
    };
  }

  async removeProfileLocation(userId: string): Promise<void> {
    const now = new Date();
    await getProfileLocationsCollection().updateOne(
      { userId },
      {
        $set: {
          visible: false,
          city: null,
          country: null,
          updatedAt: now,
        },
      }
    );

    await this.safePublish(() =>
      this.publisher.publishLocationProfileUpdated({
        userId,
        visible: false,
        updatedAt: now.toISOString(),
      })
    );
  }

  async getProfileLocation(
    targetUserId: string,
    viewerUserId?: string
  ): Promise<{ lat: number; lng: number; city: string | null; country: string | null; updatedAt: string }> {
    const profile = await getProfilesCollection().findOne({ userId: targetUserId });
    if (!profile || profile.isBanned) {
      throw new NotFoundError('Profile location not found', 'location_not_found');
    }

    if (viewerUserId && viewerUserId !== targetUserId) {
      const blockedIds = await getBlockedUserIds(viewerUserId);
      if (blockedIds.has(targetUserId)) {
        throw new NotFoundError('Profile location not found', 'location_not_found');
      }
    }

    if (profile.isPrivate && viewerUserId !== targetUserId) {
      if (!viewerUserId) {
        throw new ForbiddenError('This account is private', 'private_account');
      }
      const follow = await getFollowsCollection().findOne({
        followerId: viewerUserId,
        followingId: targetUserId,
      });
      if (!follow) {
        throw new ForbiddenError('This account is private', 'private_account');
      }
    }

    const loc = await getProfileLocationsCollection().findOne({ userId: targetUserId });
    if (!loc || !loc.visible) {
      throw new NotFoundError('Profile location not visible or not set', 'location_not_found');
    }

    return {
      lat: roundCoordinate(loc.lat),
      lng: roundCoordinate(loc.lng),
      city: loc.city ?? null,
      country: loc.country ?? null,
      updatedAt: loc.updatedAt instanceof Date ? loc.updatedAt.toISOString() : String(loc.updatedAt),
    };
  }

  async shareStaticLocation(
    userId: string,
    input: { conversationId: string; lat: number; lng: number; accuracy: number }
  ): Promise<{ shareId: string; messageId: string; lat: number; lng: number; accuracy: number }> {
    const perm = await this.checkConversationMembership(input.conversationId, userId);
    if (!perm.isMember || !perm.canSend) {
      throw new ForbiddenError(
        'You do not have permission to share location in this conversation',
        'not_a_member'
      );
    }

    const lat = roundCoordinate(input.lat);
    const lng = roundCoordinate(input.lng);
    const now = new Date();
    const shareOid = new ObjectId();
    const shareId = shareOid.toString();

    const doc: LocationShareDocument = {
      _id: shareOid,
      ownerId: userId,
      scope: 'conversation',
      conversationId: input.conversationId,
      lat,
      lng,
      accuracy: input.accuracy,
      liveUntil: null,
      messageId: null,
      revoked: false,
      updatedAt: now,
      createdAt: now,
    };

    const sharesCol = getLocationSharesCollection();
    await sharesCol.insertOne(doc as any);

    const messageId = await this.createChatLocationMessage({
      conversationId: input.conversationId,
      senderId: userId,
      kind: 'location_static',
      shareId,
    });

    await sharesCol.updateOne({ _id: shareOid }, { $set: { messageId } });

    return {
      shareId,
      messageId,
      lat,
      lng,
      accuracy: input.accuracy,
    };
  }

  async shareLiveLocation(
    userId: string,
    input: {
      conversationId: string;
      lat: number;
      lng: number;
      accuracy: number;
      durationMinutes: 15 | 60 | 480;
    }
  ): Promise<{
    shareId: string;
    messageId: string;
    liveUntil: string;
    lat: number;
    lng: number;
    accuracy: number;
  }> {
    const perm = await this.checkConversationMembership(input.conversationId, userId);
    if (!perm.isMember || !perm.canSend) {
      throw new ForbiddenError(
        'You do not have permission to share live location in this conversation',
        'not_a_member'
      );
    }

    const lat = roundCoordinate(input.lat);
    const lng = roundCoordinate(input.lng);
    const now = new Date();
    const liveUntil = new Date(now.getTime() + input.durationMinutes * 60 * 1000);
    const shareOid = new ObjectId();
    const shareId = shareOid.toString();

    const doc: LocationShareDocument = {
      _id: shareOid,
      ownerId: userId,
      scope: 'conversation',
      conversationId: input.conversationId,
      lat,
      lng,
      accuracy: input.accuracy,
      liveUntil,
      messageId: null,
      revoked: false,
      updatedAt: now,
      createdAt: now,
    };

    const sharesCol = getLocationSharesCollection();
    await sharesCol.insertOne(doc as any);

    const messageId = await this.createChatLocationMessage({
      conversationId: input.conversationId,
      senderId: userId,
      kind: 'location_live',
      shareId,
    });

    await sharesCol.updateOne({ _id: shareOid }, { $set: { messageId } });

    return {
      shareId,
      messageId,
      liveUntil: liveUntil.toISOString(),
      lat,
      lng,
      accuracy: input.accuracy,
    };
  }

  private async findShareOrThrow(shareId: string): Promise<LocationShareDocument> {
    if (!ObjectId.isValid(shareId)) {
      throw new NotFoundError('Location share not found', 'location_share_not_found');
    }
    const share = await getLocationSharesCollection().findOne({ _id: new ObjectId(shareId) });
    if (!share) {
      throw new NotFoundError('Location share not found', 'location_share_not_found');
    }
    return share;
  }

  async updateLiveLocation(
    userId: string,
    shareId: string,
    input: { lat: number; lng: number; accuracy: number }
  ): Promise<{
    shareId: string;
    lat: number;
    lng: number;
    accuracy: number;
    updatedAt: string;
    liveUntil: string;
  }> {
    const share = await this.findShareOrThrow(shareId);
    if (share.ownerId !== userId) {
      throw new ForbiddenError('Only the owner can update this live location share', 'forbidden');
    }
    if (!share.liveUntil) {
      throw new AppError(400, 'not_a_live_share', 'Cannot update a static location share');
    }

    const now = new Date();
    if (share.revoked || share.liveUntil.getTime() <= now.getTime()) {
      throw new AppError(
        410,
        'location_share_expired',
        'Live location sharing has ended or expired'
      );
    }

    const lat = roundCoordinate(input.lat);
    const lng = roundCoordinate(input.lng);

    await getLocationSharesCollection().updateOne(
      { _id: share._id },
      {
        $set: {
          lat,
          lng,
          accuracy: input.accuracy,
          updatedAt: now,
        },
      }
    );

    await this.safePublish(() =>
      this.publisher.publishLocationLiveUpdated({
        shareId,
        conversationId: share.conversationId,
        ownerId: userId,
        lat,
        lng,
        accuracy: input.accuracy,
        updatedAt: now.toISOString(),
        liveUntil: share.liveUntil!.toISOString(),
      })
    );

    return {
      shareId,
      lat,
      lng,
      accuracy: input.accuracy,
      updatedAt: now.toISOString(),
      liveUntil: share.liveUntil.toISOString(),
    };
  }

  async stopLiveLocation(userId: string, shareId: string): Promise<void> {
    const share = await this.findShareOrThrow(shareId);
    if (share.ownerId !== userId) {
      throw new ForbiddenError('Only the owner can stop this live location share', 'forbidden');
    }

    const now = new Date();
    if (!share.revoked) {
      await getLocationSharesCollection().updateOne(
        { _id: share._id },
        {
          $set: {
            revoked: true,
            updatedAt: now,
          },
        }
      );

      await this.safePublish(() =>
        this.publisher.publishLocationLiveStopped({
          shareId,
          conversationId: share.conversationId,
          ownerId: userId,
          revokedAt: now.toISOString(),
        })
      );
    }
  }

  async getShare(userId: string, shareId: string): Promise<LocationShareDTO> {
    const share = await this.findShareOrThrow(shareId);
    if (share.ownerId !== userId) {
      if (!share.conversationId) {
        throw new ForbiddenError('You do not have access to this location share', 'forbidden');
      }
      const perm = await this.checkConversationMembership(share.conversationId, userId);
      if (!perm.isMember) {
        throw new ForbiddenError('You are not a member of this conversation', 'not_a_member');
      }
    }

    if (share.revoked) {
      throw new AppError(410, 'location_share_ended', 'Location sharing has ended');
    }

    if (share.liveUntil && Date.now() > share.liveUntil.getTime() + LIVE_GET_GRACE_MS) {
      throw new AppError(410, 'location_share_ended', 'Live location share has expired');
    }

    return formatLocationShare(share);
  }
}

export const defaultLocationService = new LocationService();
