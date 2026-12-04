import { ObjectId, type Db } from 'mongodb';
import { profileService } from '../profiles/profile.service.js';
import { getDb, getPostsCollection, getReelsCollection } from '../../db/mongo.js';
import { defaultSocialSearchService, extractSocialHashtags } from '../search/meili.service.js';
import { defaultEngagementDepthService } from '../analytics/engagement-depth.js';
import type { UserRegisteredPayload, NebronEvent } from './types.js';

export async function handleEvent(event: NebronEvent, customDb?: Db): Promise<void> {
  switch (event.type) {
    case 'auth.user.registered': {
      const data = event.data as UserRegisteredPayload;
      if (!data || !data.userId || !data.email) {
        throw new Error(
          `Invalid payload for 'auth.user.registered': missing userId or email: ${JSON.stringify(event.data)}`
        );
      }
      console.log(`[EventConsumer] Processing 'auth.user.registered' for user ${data.userId} (${data.email})`);
      const profile = await profileService.createProfileFromEvent(data.userId, data.email);
      console.log(`[EventConsumer] Profile created/verified: username=${profile.username}, userId=${profile.userId}`);
      break;
    }

    case 'auth.session.revoked': {
      console.log(`[EventConsumer] Received 'auth.session.revoked':`, event.data);
      break;
    }

    case 'core.post.created': {
      const data = event.data as {
        postId?: string;
        authorId?: string;
        body?: string;
        hashtags?: string[];
        createdAt?: string;
      };
      if (data?.postId && data.authorId && data.body) {
        await defaultSocialSearchService.indexPost({
          id: data.postId,
          authorId: data.authorId,
          body: data.body,
          hashtags: data.hashtags ?? extractSocialHashtags(data.body),
          createdAt: data.createdAt ?? new Date(),
        });
      }
      break;
    }

    case 'core.post.updated': {
      const data = event.data as {
        postId?: string;
        body?: string;
        hashtags?: string[];
      };
      if (data?.postId && typeof data.body === 'string') {
        await defaultSocialSearchService.updatePost(data.postId, data.body, data.hashtags);
      }
      break;
    }

    case 'core.post.edited': {
      const data = event.data as { postId?: string; body?: string };
      if (data?.postId && typeof data.body === 'string') {
        const doc = ObjectId.isValid(data.postId)
          ? await getPostsCollection().findOne({ _id: new ObjectId(data.postId), deleted: false })
          : null;
        await defaultSocialSearchService.updatePost(
          data.postId,
          data.body,
          doc?.hashtags ?? extractSocialHashtags(data.body)
        );
      }
      break;
    }

    case 'core.post.deleted': {
      const data = event.data as { postId?: string };
      if (data?.postId) {
        await defaultSocialSearchService.deletePost(data.postId);
      }
      break;
    }

    case 'core.reel.created': {
      const data = event.data as { reelId?: string; authorId?: string; at?: string };
      if (data?.reelId) {
        const doc = ObjectId.isValid(data.reelId)
          ? await getReelsCollection().findOne({ _id: new ObjectId(data.reelId), deleted: false })
          : null;
        if (doc) {
          await defaultSocialSearchService.indexReel({
            id: doc._id.toString(),
            authorId: doc.authorId,
            caption: doc.caption ?? null,
            createdAt: doc.createdAt,
            likeCount: doc.likeCount ?? 0,
            viewCount: doc.viewCount ?? 0,
          });
        }
      }
      break;
    }

    case 'core.rec.feedback': {
      const fb = (event.data ?? {}) as Record<string, unknown>;
      if (fb.userId && fb.targetType && fb.targetId) {
        const database = customDb ?? getDb();
        await database.collection('analytics_rec_feedback').insertOne({
          userId: String(fb.userId),
          targetType: String(fb.targetType),
          targetId: String(fb.targetId),
          reason: String(fb.reason ?? 'unknown'),
          at: fb.at ? new Date(String(fb.at)) : new Date(),
          loggedAt: new Date(),
        });
      }
      break;
    }

    default: {
      const handledEngagement = await defaultEngagementDepthService.ingestStreamEvent(
        event.type,
        event.data,
        customDb
      );
      if (!handledEngagement) {
        console.log(`[EventConsumer] Unhandled event type '${event.type}' - skipping`);
      }
      break;
    }
  }
}
