import { MongoClient, Db, Collection, ClientSession, type ObjectId } from 'mongodb';
import { env } from '../config/env.js';

export type UserTheme = 'light' | 'dark' | 'system';
export type MessageRequestPolicy = 'everyone' | 'known' | 'nobody';
export type PrivacyVisibility = 'everyone' | 'contacts' | 'nobody';
export type PresenceVisibility = 'everyone' | 'followers' | 'mutuals' | 'nobody';

export interface UserPrivacy {
  showOnlineStatus: PrivacyVisibility;
  showLastSeen: PrivacyVisibility;
  sendReadReceipts: boolean;
}

export const DEFAULT_PRIVACY: UserPrivacy = {
  showOnlineStatus: 'everyone',
  showLastSeen: 'contacts',
  sendReadReceipts: true,
};

export type SocialConnectionProvider = 'youtube' | 'github' | 'facebook' | 'x' | 'linkedin' | 'spotify' | 'steam';

export interface ConnectedSocialAccount {
  provider: SocialConnectionProvider;
  externalId: string;
  username: string;
  name: string | null;
  avatar: string | null;
  count: number | null;
  countLabel: 'subscribers' | 'followers' | 'connections';
  profileUrl: string | null;
  verified: boolean;
  connectedAt: string;
  verifiedAt: string;
}

export interface ProfileDocument {
  _id?: any;
  userId: string;
  username: string;
  email?: string | null;
  name: string | null;
  dateOfBirth: Date | string | null;
  about: string | null;
  bio: string | null;
  link?: string | null;
  language: string;
  theme: UserTheme;
  messageRequestPolicy?: MessageRequestPolicy;
  privacy?: UserPrivacy;
  presenceVisibility?: PresenceVisibility;
  online?: boolean;
  lastSeenAt?: Date | string | null;
  avatarKey: string | null;
  bannerKey: string | null;
  followerCount?: number;
  followingCount?: number;
  postCount?: number;
  isAdmin?: boolean;
  isBanned?: boolean;
  bannedAt?: Date | null;
  bannedReason?: string | null;
  verified?: boolean;
  verifiedAt?: Date | null;
  verifiedBy?: string | null;
  verificationCategory?: string | null;
  isPrivate?: boolean;
  enableCreatorStudio?: boolean;
  focus_auto_reply?: string | null;
  focus_auto_reply_enabled?: boolean;
  phone_hash?: string | null;
  premiumPlan?: 'free' | 'crystel_lite' | 'crystel' | null;
  premiumUntil?: Date | null;
  premiumBadgeLabel?: string | null;
  premiumBadgeColor?: string | null;
  driveBoostGb?: number | null;
  includedBoosts?: number | null;
  connectedAccounts?: ConnectedSocialAccount[];
  createdAt: Date;
  updatedAt: Date;
}

export type FollowRequestStatus = 'pending' | 'accepted' | 'cancelled';

export interface FollowRequestDocument {
  _id?: any;
  requesterId: string;
  targetId: string;
  status: FollowRequestStatus;
  createdAt: Date;
  reviewedAt: Date | null;
}

export type VerificationCategory =
  | 'creator'
  | 'brand'
  | 'public_figure'
  | 'journalist'
  | 'government'
  | 'other';

export type VerificationRequestStatus = 'pending' | 'approved' | 'rejected';

export interface VerificationRequestDocument {
  _id?: any;
  userId: string;
  category: VerificationCategory;
  reason: string;
  documentUrl: string | null;
  status: VerificationRequestStatus;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  createdAt: Date;
}

export interface HashtagFollowDocument {
  _id?: any;
  userId: string;
  tag: string;
  createdAt: Date;
}

export interface BannedHashtagDocument {
  _id?: any;
  tag: string;
  bannedBy: string;
  reason: string;
  bannedAt: Date;
}

export type ModerationQueueContentType = 'post' | 'comment' | 'reel';
export type ModerationQueueStatus = 'pending' | 'approved' | 'removed';

export interface ModerationQueueDocument {
  _id?: any;
  type: ModerationQueueContentType;
  contentId: string;
  authorId: string;
  reason: 'banned_hashtag';
  metadata: {
    tag: string;
    contentPreview: string;
  };
  status: ModerationQueueStatus;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

export interface PostDocument {
  _id?: any;
  authorId: string;
  body: string;
  imageKey: string | null;
  imageUrl: string | null;
  blurhash?: string | null;
  mentions?: string[];
  hashtags?: string[];
  likeCount: number;
  commentCount: number;
  saveCount?: number;
  shareCount?: number;
  viaBotId?: string | null;
  viaBotName?: string | null;
  deleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PostLikeDocument {
  _id?: any;
  postId: any;
  userId: string;
  createdAt: Date;
}

export interface CommentDocument {
  _id?: any;
  targetType?: 'post' | 'reel';
  postId?: any;
  reelId?: any;
  authorId: string;
  body: string;
  parentCommentId?: ObjectId | null;
  replyToUserId?: string | null;
  likeCount?: number;
  replyCount?: number;
  saveCount?: number;
  shareCount?: number;
  pinned?: boolean;
  pinnedAt?: Date | null;
  editedAt?: Date | null;
  mentions?: string[];
  hashtags?: string[];
  viaBotId?: string | null;
  viaBotName?: string | null;
  deleted: boolean;
  createdAt: Date;
}

export interface SavedPostDocument {
  _id?: any;
  userId: string;
  postId: any;
  savedAt: Date;
}

export interface SavedReelDocument {
  _id?: any;
  userId: string;
  reelId: any;
  savedAt: Date;
}

export interface SavedCommentDocument {
  _id?: any;
  userId: string;
  commentId: any;
  savedAt: Date;
}

export interface HashtagDocument {
  _id: string;
  tag: string;
  firstPostId: string;
  createdAt: Date;
}

export interface CommentLikeDocument {
  _id?: any;
  commentId: any;
  userId: string;
  createdAt: Date;
}

export interface CommentReactionDocument {
  _id?: any;
  commentId: ObjectId;
  emoji: string;
  userId: string;
  createdAt: Date;
}

export interface CommentThreadDepthDocument {
  _id: ObjectId;
  commentId: ObjectId;
  postId: ObjectId;
  targetType?: 'post' | 'reel';
  depth: number;
  authorId: string;
  createdAt: Date;
}

export type StickerPackOwnerType = 'user' | 'space';
export type StickerFormat = 'webp' | 'gif' | 'apng' | 'png';

export interface StickerPackDocument {
  _id?: any;
  ownerId: string;
  ownerType: StickerPackOwnerType;
  spaceId?: string | null;
  name: string;
  description?: string;
  coverStickerKey: string;
  coverStickerUrl: string;
  isPublic: boolean;
  shareCode?: string | null;
  usageCount?: number;
  installCount?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface StickerDocument {
  _id?: any;
  id: string;
  packId: string;
  name: string;
  fileKey: string;
  fileUrl: string;
  format: StickerFormat;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: Date;
}

export interface UserSavedStickerPackDocument {
  _id?: any;
  userId: string;
  packId: string;
  addedAt: Date;
}

export interface UserFavoriteStickerDocument {
  _id?: any;
  userId: string;
  stickerId: string;
  packId: string;
  createdAt: Date;
}

export interface ContactsUploadDocument {
  _id?: any;
  userId: string;
  uploadedAt: Date;
  contactCount: number;
  matchedCount: number;
  contactsHash: string;
  expiresAt: Date;
}

export type InviteStatus = 'pending' | 'accepted' | 'expired';

export interface InviteDocument {
  _id?: any;
  inviterId: string;
  email: string;
  emailPlain: string;
  status: InviteStatus;
  inviteCode: string;
  acceptedByUserId?: string | null;
  acceptedAt?: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface ReferralDocument {
  _id?: any;
  inviterId: string;
  inviteeId: string;
  inviteCode: string;
  acceptedAt: Date;
}

export type LocationShareScope = 'profile' | 'conversation';

export interface LocationShareDocument {
  _id?: any;
  ownerId: string;
  scope: LocationShareScope;
  conversationId: string | null;
  lat: number;
  lng: number;
  accuracy: number;
  liveUntil: Date | null;
  messageId: string | null;
  revoked: boolean;
  updatedAt: Date;
  createdAt: Date;
}

export interface ProfileLocationDocument {
  _id?: any;
  userId: string;
  lat: number;
  lng: number;
  city: string | null;
  country: string | null;
  visible: boolean;
  updatedAt: Date;
}

export type LiveStreamCategory = 'gaming' | 'music' | 'talk' | 'education' | 'other';
export type LiveStreamStatus = 'scheduled' | 'live' | 'ended';
export type LiveStreamIngestType = 'rtmp' | 'whip';
export type LiveStreamEndReason = 'host_ended' | 'livekit_closed' | 'max_duration' | 'error';

export type LiveStreamAudience = 'everyone' | 'followers';

export interface LiveStreamDocument {
  _id?: any;
  hostId: string;
  title: string;
  category: LiveStreamCategory;
  audience?: LiveStreamAudience;
  thumbnailUrl?: string | null;
  roomName: string;
  status: LiveStreamStatus;
  startedAt: Date | null;
  endedAt: Date | null;
  viewerCount: number;
  peakViewerCount: number;
  rtmpUrl: string;
  streamKey: string;
  whipUrl?: string | null;
  ingestType: LiveStreamIngestType;
  ingressId?: string | null;
  endedBy: string | null;
  endReason: LiveStreamEndReason | null;
  createdAt: Date;
}

export interface LiveStreamViewerDocument {
  _id?: any;
  streamId: string;
  userId: string;
  joinedAt: Date;
  leftAt: Date | null;
}

export interface LiveStreamMessageDocument {
  _id?: any;
  streamId: string;
  userId: string;
  body: string;
  createdAt: Date;
}

export interface SignedPreKeyData {
  id: number;
  publicKey: string;
  signature: string;
}

export interface OneTimePreKeyData {
  id: number;
  publicKey: string;
}

export interface KyberPreKeyData {
  id: number;
  publicKey: string;
  signature: string;
}

export interface UserKeyDocument {
  _id?: any;
  userId: string;
  deviceId: string;
  identityPublicKey: string;
  signedPreKey: SignedPreKeyData;
  oneTimePreKeys: OneTimePreKeyData[];
  kyberPreKey: KyberPreKeyData;
  registrationId: number;
  createdAt: Date;
  updatedAt: Date;
}

export type EngagementEventType =
  | 'like'
  | 'comment'
  | 'reply'
  | 'reaction'
  | 'save'
  | 'share'
  | 'view_long'
  | 'dm_share';

export interface EngagementEventDocument {
  _id?: any;
  contentType: AnalyticsContentType;
  contentId: string;
  userId: string;
  event: EngagementEventType;
  emoji?: string;
  refId?: string;
  at: Date;
}

export interface FollowDocument {
  _id?: any;
  followerId: string;
  followingId: string;
  createdAt: Date;
}

export type ReportTargetType = 'user' | 'post' | 'comment' | 'message';
export type ReportReason =
  | 'spam'
  | 'harassment'
  | 'hate'
  | 'sexual'
  | 'violence'
  | 'self_harm'
  | 'impersonation'
  | 'other';
export type ReportStatus = 'pending' | 'resolved' | 'dismissed';

export interface ReportDocument {
  _id?: any;
  reporterId: string;
  targetType: ReportTargetType;
  targetId: string;
  targetOwnerId: string;
  reason: ReportReason;
  details?: string;
  status: ReportStatus;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  resolutionNote: string | null;
  createdAt: Date;
}

export type AdminActionType =
  | 'dismiss_report'
  | 'resolve_report'
  | 'ban_user'
  | 'delete_post'
  | 'delete_comment'
  | 'warn_user';
export type AdminActionTargetType = 'user' | 'post' | 'comment' | 'report';

export interface AdminActionDocument {
  _id?: any;
  adminId: string;
  action: AdminActionType;
  targetType: AdminActionTargetType;
  targetId: string;
  details?: Record<string, any>;
  createdAt: Date;
}

export interface StoryViewerEntry {
  userId: string;
  viewedAt: Date;
}

export interface StoryDocument {
  _id?: any;
  authorId: string;
  mediaType: 'image' | 'video';
  mediaKey: string;
  mediaUrl: string;
  thumbnailKey: string | null;
  duration: number;
  caption: string | null;
  viewers: StoryViewerEntry[];
  viewerCount?: number;
  authorViewed?: boolean;
  expiresAt: Date;
  createdAt: Date;
}

export interface ReelDocument {
  _id?: any;
  authorId: string;
  caption: string | null;
  videoKey: string;
  videoUrl: string;
  thumbnailKey: string | null;
  thumbnailUrl: string | null;
  blurhash?: string | null;
  duration: number;
  viewCount: number;
  likeCount: number;
  commentCount: number;
  saveCount?: number;
  shareCount?: number;
  viaBotId?: string | null;
  viaBotName?: string | null;
  deleted: boolean;
  deletedAt?: Date | null;
  r2DeletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReelLikeDocument {
  _id?: any;
  reelId: any;
  userId: string;
  createdAt: Date;
}

export type AnalyticsContentType = 'post' | 'reel' | 'story';
export type AnalyticsSource = 'feed' | 'profile' | 'explore' | 'shared' | 'hashtag' | 'recommendations';
export type FollowSourceType = 'profile' | 'feed' | 'reel' | 'search' | 'suggestion' | 'other';

export interface UnfollowEventDocument {
  _id?: any;
  followerId: string;
  followingId: string;
  at: Date;
}

export interface ImpressionDocument {
  _id?: any;
  userId: string;
  contentType: AnalyticsContentType;
  contentId: string;
  source: AnalyticsSource;
  seenAt: Date;
}

export interface ContentViewDocument {
  _id?: any;
  userId: string;
  contentType: 'post' | 'reel' | 'story';
  contentId: string;
  sessionId: string;
  startedAt: Date;
  endedAt: Date | null;
  watchedSeconds: number;
  totalSeconds: number;
  completed: boolean;
  source: string;
  tapsForward?: number;
  tapsBack?: number;
  exited?: boolean;
  replayed?: boolean;
}

export interface ProfileVisitDocument {
  _id?: any;
  visitorId: string;
  visitedUserId: string;
  at: Date;
}

export interface FollowSourceDocument {
  _id?: any;
  followerId: string;
  followingId: string;
  source: FollowSourceType;
  at: Date;
}

export interface ShareEventDocument {
  _id?: any;
  contentType: 'post' | 'reel' | 'comment';
  contentId: string;
  byUserId: string;
  at: Date;
}

export interface AnalyticsDailyDocument {
  _id?: any;
  contentType: AnalyticsContentType;
  contentId: string;
  authorId: string;
  preview?: string;
  contentCreatedAt?: Date;
  date: string; // 'YYYY-MM-DD'
  impressions: number;
  reach: number;
  views: number;
  uniqueViews: number;
  watchSeconds: number;
  completions: number;
  tapsForward: number;
  tapsBack: number;
  exits: number;
  replays: number;
  likes: number;
  comments: number;
  replies: number;
  shares: number;
  saves: number;
  profileVisits: number;
  newFollowers: number;
  updatedAt: Date;
}

export interface CreatorDailyStatsDocument {
  _id?: any;
  userId: string;
  date: string; // 'YYYY-MM-DD'
  totalFollowers: number;
  followersGained: number;
  totalLikesReceived: number;
  totalViews: number;
  totalImpressions: number;
  totalReach: number;
  totalCommentsReceived: number;
  totalSharesReceived: number;
  totalSavesReceived: number;
  profileVisits: number;
  postsCreated: number;
  reelsCreated: number;
  storiesCreated: number;
  updatedAt: Date;
}

export interface PlatformDailyStatsDocument {
  _id?: any;
  date: string; // 'YYYY-MM-DD'
  users: {
    total: number;
    new: number;
    dau: number;
    wau: number;
    mau: number;
    banned: number;
    verified: number;
  };
  content: {
    postsCreated: number;
    reelsCreated: number;
    storiesCreated: number;
    totalLikes: number;
    totalComments: number;
    totalShares: number;
    totalSaves: number;
  };
  chat: {
    messagesSent: number;
    conversationsActive: number;
    callsMade: number;
    callMinutes: number;
  };
  moderation: {
    reportsCreated: number;
    reportsResolved: number;
    usersBanned: number;
    avgResolutionTimeHours: number;
  };
  updatedAt: Date;
}

export type ReportScheduleDayOfWeek = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

export interface ReportScheduleDocument {
  _id?: any;
  userId: string;
  scheduleType: 'weekly' | 'monthly';
  dayOfWeek?: ReportScheduleDayOfWeek;
  dayOfMonth?: number; // 1..28
  timeOfDay: string; // 'HH:00'
  timezone: string;
  email: string;
  active: boolean;
  lastSentAt: Date | null;
  lastReportSummary?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(url: string = env.MONGO_URL): Promise<{ client: MongoClient; db: Db }> {
  if (client && db) {
    return { client, db };
  }

  client = new MongoClient(url, {
    maxPoolSize: 20,
    minPoolSize: 1,
    family: 4,
    serverSelectionTimeoutMS: 5000,
  });

  await client.connect();
  db = client.db();

  await initMongoIndexes(db);

  return { client, db };
}

export async function initMongoIndexes(database: Db): Promise<void> {
  const profiles = database.collection<ProfileDocument>('profiles');

  await profiles.createIndex({ userId: 1 }, { unique: true, name: 'idx_profiles_userId_unique' });
  await profiles.createIndex({ username: 1 }, { unique: true, name: 'idx_profiles_username_unique' });
  // TODO: Add text index on name for user search when search module is implemented

  const relationships = database.collection('relationships');
  await relationships.createIndex(
    { fromUserId: 1, toUserId: 1 },
    { unique: true, name: 'idx_relationships_from_to_unique' }
  );
  await relationships.createIndex(
    { fromUserId: 1, blocked: 1 },
    { name: 'idx_relationships_from_blocked' }
  );

  const posts = database.collection<PostDocument>('posts');
  await posts.createIndex({ authorId: 1, createdAt: -1 }, { name: 'idx_posts_authorId_createdAt' });
  await posts.createIndex({ createdAt: -1 }, { name: 'idx_posts_createdAt' });
  await posts.createIndex({ deleted: 1, createdAt: -1 }, { name: 'idx_posts_deleted_createdAt' });
  await posts.createIndex(
    { hashtags: 1, deleted: 1, createdAt: -1 },
    { name: 'idx_posts_hashtags_deleted_createdAt' }
  );

  const postLikes = database.collection<PostLikeDocument>('post_likes');
  await postLikes.createIndex({ postId: 1, userId: 1 }, { unique: true, name: 'idx_post_likes_postId_userId_unique' });
  await postLikes.createIndex({ userId: 1 }, { name: 'idx_post_likes_userId' });

  const comments = database.collection<CommentDocument>('comments');
  await comments.createIndex({ postId: 1, createdAt: 1 }, { name: 'idx_comments_postId_createdAt' });
  await comments.createIndex(
    { postId: 1, parentCommentId: 1, createdAt: 1 },
    { name: 'idx_comments_postId_parent_createdAt' }
  );
  await comments.createIndex(
    { postId: 1, parentCommentId: 1, likeCount: -1 },
    { name: 'idx_comments_postId_parent_likeCount' }
  );
  await comments.createIndex(
    { postId: 1, parentCommentId: 1, pinned: -1, pinnedAt: 1, likeCount: -1, createdAt: -1 },
    { name: 'idx_comments_postId_parent_pinned_top' }
  );
  await comments.createIndex(
    { postId: 1, parentCommentId: 1, pinned: -1, pinnedAt: 1, createdAt: -1 },
    { name: 'idx_comments_postId_parent_pinned_new' }
  );
  await comments.createIndex({ reelId: 1, createdAt: 1 }, { sparse: true, name: 'idx_comments_reelId_createdAt' });
  await comments.createIndex(
    { reelId: 1, parentCommentId: 1, createdAt: 1 },
    { sparse: true, name: 'idx_comments_reelId_parent_createdAt' }
  );
  await comments.createIndex(
    { reelId: 1, parentCommentId: 1, likeCount: -1 },
    { sparse: true, name: 'idx_comments_reelId_parent_likeCount' }
  );
  await comments.createIndex(
    { parentCommentId: 1, createdAt: 1 },
    { sparse: true, name: 'idx_comments_parentCommentId_createdAt' }
  );
  await comments.createIndex({ authorId: 1 }, { name: 'idx_comments_authorId' });

  const commentLikes = database.collection<CommentLikeDocument>('comment_likes');
  await commentLikes.createIndex(
    { commentId: 1, userId: 1 },
    { unique: true, name: 'idx_comment_likes_commentId_userId_unique' }
  );
  await commentLikes.createIndex({ userId: 1 }, { name: 'idx_comment_likes_userId' });

  const follows = database.collection<FollowDocument>('follows');
  await follows.createIndex({ followerId: 1, followingId: 1 }, { unique: true, name: 'idx_follows_follower_following_unique' });
  await follows.createIndex({ followingId: 1 }, { name: 'idx_follows_followingId' });

  const reports = database.collection<ReportDocument>('reports');
  await reports.createIndex({ status: 1, createdAt: -1 }, { name: 'idx_reports_status_createdAt' });
  await reports.createIndex({ targetType: 1, targetId: 1 }, { name: 'idx_reports_target' });
  await reports.createIndex({ reporterId: 1, createdAt: -1 }, { name: 'idx_reports_reporterId_createdAt' });

  const adminActions = database.collection<AdminActionDocument>('admin_actions');
  await adminActions.createIndex({ adminId: 1, createdAt: -1 }, { name: 'idx_admin_actions_adminId_createdAt' });
  await adminActions.createIndex({ targetType: 1, targetId: 1 }, { name: 'idx_admin_actions_target' });

  const stories = database.collection<StoryDocument>('stories');
  await stories.createIndex({ authorId: 1, expiresAt: -1 }, { name: 'idx_stories_authorId_expiresAt' });
  await stories.createIndex({ expiresAt: 1 }, { name: 'idx_stories_expiresAt' });

  const reels = database.collection<ReelDocument>('reels');
  await reels.createIndex({ authorId: 1, deleted: 1, createdAt: -1 }, { name: 'idx_reels_authorId_deleted_createdAt' });
  await reels.createIndex({ deleted: 1, createdAt: -1 }, { name: 'idx_reels_deleted_createdAt' });
  await reels.createIndex({ deleted: 1, r2DeletedAt: 1 }, { name: 'idx_reels_deleted_r2DeletedAt' });

  const reelLikes = database.collection<ReelLikeDocument>('reel_likes');
  await reelLikes.createIndex({ reelId: 1, userId: 1 }, { unique: true, name: 'idx_reel_likes_reelId_userId_unique' });
  await reelLikes.createIndex({ userId: 1 }, { name: 'idx_reel_likes_userId' });

  // Migration: rename any legacy profilePicUrl field
  try {
    await profiles.updateMany(
      { profilePicUrl: { $exists: true } } as any,
      { $unset: { profilePicUrl: '' } } as any
    );
  } catch {
    // Ignore migration error if already migrated
  }

  // V4-1 Migration: backfill threading and like counters on comments (run once)
  try {
    const migrations = database.collection('migrations');
    const migrationId = 'v4_1_comments_threading';
    const migrated = await migrations.findOne({ _id: migrationId as any });
    if (!migrated) {
      await comments.updateMany(
        { parentCommentId: { $exists: false } } as any,
        { $set: { parentCommentId: null, likeCount: 0, replyCount: 0 } } as any
      );
      await comments.updateMany(
        { likeCount: { $exists: false } } as any,
        { $set: { likeCount: 0 } } as any
      );
      await comments.updateMany(
        { replyCount: { $exists: false } } as any,
        { $set: { replyCount: 0 } } as any
      );
      await migrations.updateOne(
        { _id: migrationId as any },
        { $setOnInsert: { _id: migrationId, appliedAt: new Date() } },
        { upsert: true }
      );
    }
  } catch {
    // Ignore migration error if already migrated concurrently
  }

  const hashtags = database.collection<HashtagDocument>('hashtags');
  await hashtags.createIndex({ createdAt: -1 }, { name: 'idx_hashtags_createdAt' });

  // V4-2 Migration: backfill pinned/editedAt/mentions/hashtags on comments and posts (run once)
  try {
    const migrations = database.collection('migrations');
    const migrationId = 'v4_2_comments_posts_advanced';
    const migrated = await migrations.findOne({ _id: migrationId as any });
    if (!migrated) {
      await comments.updateMany(
        { pinned: { $exists: false } } as any,
        { $set: { pinned: false, pinnedAt: null, editedAt: null } } as any
      );
      await comments.updateMany(
        { editedAt: { $exists: false } } as any,
        { $set: { editedAt: null } } as any
      );
      await comments.updateMany(
        { pinnedAt: { $exists: false } } as any,
        { $set: { pinnedAt: null } } as any
      );
      await comments.updateMany(
        { mentions: { $exists: false } } as any,
        { $set: { mentions: [] } } as any
      );
      await comments.updateMany(
        { hashtags: { $exists: false } } as any,
        { $set: { hashtags: [] } } as any
      );
      await posts.updateMany(
        { mentions: { $exists: false } } as any,
        { $set: { mentions: [] } } as any
      );
      await posts.updateMany(
        { hashtags: { $exists: false } } as any,
        { $set: { hashtags: [] } } as any
      );
      await migrations.updateOne(
        { _id: migrationId as any },
        { $setOnInsert: { _id: migrationId, appliedAt: new Date() } },
        { upsert: true }
      );
    }
  } catch {
    // Ignore migration error if already migrated concurrently
  }

  // V4-3 Collections & Migration: saved_posts, saved_reels, saved_comments + saveCount/shareCount
  const savedPosts = database.collection<SavedPostDocument>('saved_posts');
  await savedPosts.createIndex({ userId: 1, savedAt: -1 }, { name: 'idx_saved_posts_userId_savedAt' });
  await savedPosts.createIndex({ userId: 1, postId: 1 }, { unique: true, name: 'idx_saved_posts_userId_postId_unique' });

  const savedReels = database.collection<SavedReelDocument>('saved_reels');
  await savedReels.createIndex({ userId: 1, savedAt: -1 }, { name: 'idx_saved_reels_userId_savedAt' });
  await savedReels.createIndex({ userId: 1, reelId: 1 }, { unique: true, name: 'idx_saved_reels_userId_reelId_unique' });

  const savedComments = database.collection<SavedCommentDocument>('saved_comments');
  await savedComments.createIndex({ userId: 1, savedAt: -1 }, { name: 'idx_saved_comments_userId_savedAt' });
  await savedComments.createIndex(
    { userId: 1, commentId: 1 },
    { unique: true, name: 'idx_saved_comments_userId_commentId_unique' }
  );

  try {
    const migrations = database.collection('migrations');
    const migrationId = 'v4_3_saves_and_shares';
    const migrated = await migrations.findOne({ _id: migrationId as any });
    if (!migrated) {
      for (const col of [posts, reels, comments]) {
        await col.updateMany(
          { saveCount: { $exists: false } } as any,
          { $set: { saveCount: 0 } } as any
        );
        await col.updateMany(
          { shareCount: { $exists: false } } as any,
          { $set: { shareCount: 0 } } as any
        );
      }
      await migrations.updateOne(
        { _id: migrationId as any },
        { $setOnInsert: { _id: migrationId, appliedAt: new Date() } },
        { upsert: true }
      );
    }
  } catch {
    // Ignore migration error if already migrated concurrently
  }

  // V4-4 Analytics Collections & Retention TTL Indexes
  const ttlSeconds = env.DECISION_ANALYTICS_RETENTION === '90d-raw' ? 90 * 24 * 60 * 60 : undefined;

  const ensureSafeIndex = async (
    col: Collection<any>,
    keys: Record<string, 1 | -1>,
    options: Record<string, unknown>
  ) => {
    try {
      await col.createIndex(keys, options as any);
    } catch (err: any) {
      if (err?.code === 85 || err?.code === 86) {
        if (options.name) {
          await col.dropIndex(String(options.name)).catch(() => {});
        }
        await col.createIndex(keys, options as any);
      } else {
        throw err;
      }
    }
  };

  const impressions = database.collection<ImpressionDocument>('impressions');
  await ensureSafeIndex(
    impressions,
    { seenAt: 1 },
    ttlSeconds !== undefined
      ? { expireAfterSeconds: ttlSeconds, name: 'idx_impressions_seenAt_ttl' }
      : { name: 'idx_impressions_seenAt' }
  );
  await impressions.createIndex({ contentId: 1, seenAt: 1 }, { name: 'idx_impressions_contentId_seenAt' });
  await impressions.createIndex({ userId: 1, seenAt: 1 }, { name: 'idx_impressions_userId_seenAt' });

  const contentViews = database.collection<ContentViewDocument>('content_views');
  await ensureSafeIndex(
    contentViews,
    { startedAt: 1 },
    ttlSeconds !== undefined
      ? { expireAfterSeconds: ttlSeconds, name: 'idx_content_views_startedAt_ttl' }
      : { name: 'idx_content_views_startedAt' }
  );
  await contentViews.createIndex({ contentId: 1, startedAt: 1 }, { name: 'idx_content_views_contentId_startedAt' });
  await contentViews.createIndex({ userId: 1, startedAt: 1 }, { name: 'idx_content_views_userId_startedAt' });

  const profileVisits = database.collection<ProfileVisitDocument>('profile_visits');
  await ensureSafeIndex(
    profileVisits,
    { at: 1 },
    ttlSeconds !== undefined
      ? { expireAfterSeconds: ttlSeconds, name: 'idx_profile_visits_at_ttl' }
      : { name: 'idx_profile_visits_at' }
  );
  await profileVisits.createIndex({ visitedUserId: 1, at: -1 }, { name: 'idx_profile_visits_visitedUserId_at' });

  const followSources = database.collection<FollowSourceDocument>('follow_sources');
  await followSources.createIndex({ followingId: 1, at: -1 }, { name: 'idx_follow_sources_followingId_at' });
  await followSources.createIndex({ followerId: 1, followingId: 1 }, { name: 'idx_follow_sources_pair' });

  const unfollowEvents = database.collection<UnfollowEventDocument>('unfollow_events');
  await unfollowEvents.createIndex({ followingId: 1, at: -1 }, { name: 'idx_unfollow_events_followingId_at' });
  await unfollowEvents.createIndex({ followerId: 1, followingId: 1 }, { name: 'idx_unfollow_events_pair' });

  const shareEvents = database.collection<ShareEventDocument>('share_events');
  await ensureSafeIndex(
    shareEvents,
    { at: 1 },
    ttlSeconds !== undefined
      ? { expireAfterSeconds: ttlSeconds, name: 'idx_share_events_at_ttl' }
      : { name: 'idx_share_events_at' }
  );
  await shareEvents.createIndex({ contentType: 1, contentId: 1, at: 1 }, { name: 'idx_share_events_content_at' });

  const analyticsDaily = database.collection<AnalyticsDailyDocument>('analytics_daily');
  await analyticsDaily.createIndex(
    { contentType: 1, contentId: 1, date: 1 },
    { unique: true, name: 'idx_analytics_daily_unique' }
  );
  await analyticsDaily.createIndex({ authorId: 1, date: 1 }, { name: 'idx_analytics_daily_author_date' });

  const creatorDailyStats = database.collection<CreatorDailyStatsDocument>('creator_daily_stats');
  await creatorDailyStats.createIndex(
    { userId: 1, date: 1 },
    { unique: true, name: 'idx_creator_daily_stats_unique' }
  );

  // V4.5-1 Collections: comment_reactions, comment_thread_depth, engagement_events
  const commentReactions = database.collection<CommentReactionDocument>('comment_reactions');
  await commentReactions.createIndex(
    { commentId: 1, emoji: 1, userId: 1 },
    { unique: true, name: 'idx_comment_reactions_unique' }
  );
  await commentReactions.createIndex({ commentId: 1 }, { name: 'idx_comment_reactions_commentId' });

  const commentThreadDepth = database.collection<CommentThreadDepthDocument>('comment_thread_depth');
  await commentThreadDepth.createIndex(
    { postId: 1, depth: 1 },
    { name: 'idx_comment_thread_depth_postId_depth' }
  );
  await commentThreadDepth.createIndex(
    { authorId: 1, createdAt: -1 },
    { name: 'idx_comment_thread_depth_authorId_createdAt' }
  );

  const engagementEvents = database.collection<EngagementEventDocument>('engagement_events');
  await ensureSafeIndex(
    engagementEvents,
    { at: 1 },
    ttlSeconds !== undefined
      ? { expireAfterSeconds: ttlSeconds, name: 'idx_engagement_events_at_ttl' }
      : { name: 'idx_engagement_events_at' }
  );
  await engagementEvents.createIndex(
    { contentType: 1, contentId: 1, event: 1, at: -1 },
    { name: 'idx_engagement_events_content_event_at' }
  );
  await engagementEvents.createIndex(
    { contentType: 1, contentId: 1, at: 1 },
    { name: 'idx_engagement_events_content_at' }
  );
  await engagementEvents.createIndex(
    { userId: 1, at: -1 },
    { name: 'idx_engagement_events_userId_at' }
  );
  await engagementEvents.createIndex(
    { refId: 1 },
    { unique: true, sparse: true, name: 'idx_engagement_events_refId_unique' }
  );

  // V4.5-3 Platform-wide daily rollup stats
  const platformDailyStats = database.collection<PlatformDailyStatsDocument>('platform_daily_stats');
  await platformDailyStats.createIndex(
    { date: 1 },
    { unique: true, name: 'idx_platform_daily_stats_date_unique' }
  );

  // V4.5-4 Scheduled analytics email reports
  const reportSchedules = database.collection<ReportScheduleDocument>('report_schedules');
  await reportSchedules.createIndex(
    { active: 1, scheduleType: 1 },
    { name: 'idx_report_schedules_active_type' }
  );
  await reportSchedules.createIndex(
    { userId: 1, active: 1 },
    { name: 'idx_report_schedules_user_active' }
  );

  const verificationRequests = database.collection<VerificationRequestDocument>('verification_requests');
  await verificationRequests.createIndex(
    { status: 1, createdAt: -1 },
    { name: 'idx_verification_requests_status_created' }
  );
  await verificationRequests.createIndex(
    { userId: 1, status: 1 },
    { name: 'idx_verification_requests_user_status' }
  );

  // Backfill verified fields on existing profiles idempotently
  await database.collection<ProfileDocument>('profiles').updateMany(
    { verified: { $exists: false } },
    {
      $set: {
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        verificationCategory: null,
      },
    }
  );

  // B1-2: Hashtag following & moderation
  const hashtagFollows = database.collection<HashtagFollowDocument>('hashtag_follows');
  await hashtagFollows.createIndex(
    { userId: 1, tag: 1 },
    { unique: true, name: 'idx_hashtag_follows_user_tag_unique' }
  );
  await hashtagFollows.createIndex({ tag: 1 }, { name: 'idx_hashtag_follows_tag' });
  await hashtagFollows.createIndex(
    { userId: 1, createdAt: -1 },
    { name: 'idx_hashtag_follows_user_created' }
  );

  const bannedHashtags = database.collection<BannedHashtagDocument>('banned_hashtags');
  await bannedHashtags.createIndex(
    { tag: 1 },
    { unique: true, name: 'idx_banned_hashtags_tag_unique' }
  );

  const moderationQueue = database.collection<ModerationQueueDocument>('moderation_queue');
  await moderationQueue.createIndex(
    { status: 1, createdAt: -1 },
    { name: 'idx_moderation_queue_status_created' }
  );
  await moderationQueue.createIndex(
    { type: 1, contentId: 1 },
    { name: 'idx_moderation_queue_type_content' }
  );
  await moderationQueue.createIndex(
    { authorId: 1, createdAt: -1 },
    { name: 'idx_moderation_queue_author_created' }
  );

  // B2-1: Private accounts & follow requests
  await database.collection<ProfileDocument>('profiles').updateMany(
    { isPrivate: { $exists: false } },
    { $set: { isPrivate: false } }
  );

  // AUTOE2E-2: Creator Studio opt-in default false for existing profiles
  await database.collection<ProfileDocument>('profiles').updateMany(
    { enableCreatorStudio: { $exists: false } },
    { $set: { enableCreatorStudio: false } }
  );

  const followRequests = database.collection<FollowRequestDocument>('follow_requests');
  await followRequests.createIndex(
    { requesterId: 1, targetId: 1 },
    { unique: true, name: 'idx_follow_requests_pair_unique' }
  );
  await followRequests.createIndex(
    { targetId: 1, status: 1, createdAt: -1 },
    { name: 'idx_follow_requests_target_status_created' }
  );
  await followRequests.createIndex(
    { requesterId: 1, status: 1, createdAt: -1 },
    { name: 'idx_follow_requests_requester_status_created' }
  );

  // V6-3: Animated sticker packs & stickers
  const stickerPacks = database.collection<StickerPackDocument>('sticker_packs');
  await stickerPacks.createIndex(
    { ownerId: 1, ownerType: 1, createdAt: -1 },
    { name: 'idx_sticker_packs_ownerId_ownerType_createdAt' }
  );
  await stickerPacks.createIndex(
    { spaceId: 1, createdAt: -1 },
    { name: 'idx_sticker_packs_spaceId_createdAt' }
  );
  await stickerPacks.createIndex(
    { isPublic: 1, usageCount: -1, createdAt: -1 },
    { name: 'idx_sticker_packs_isPublic_trending' }
  );
  await stickerPacks.createIndex(
    { shareCode: 1 },
    {
      unique: true,
      partialFilterExpression: { shareCode: { $type: 'string' } },
      name: 'idx_sticker_packs_shareCode_unique',
    }
  );

  const stickers = database.collection<StickerDocument>('stickers');
  await stickers.createIndex(
    { packId: 1, createdAt: 1 },
    { name: 'idx_stickers_packId_createdAt' }
  );
  await stickers.createIndex(
    { id: 1 },
    { unique: true, name: 'idx_stickers_id_unique' }
  );

  const savedStickerPacks = database.collection<UserSavedStickerPackDocument>('user_saved_sticker_packs');
  await savedStickerPacks.createIndex(
    { userId: 1, packId: 1 },
    { unique: true, name: 'idx_saved_sticker_packs_user_pack_unique' }
  );
  await savedStickerPacks.createIndex(
    { userId: 1, addedAt: -1 },
    { name: 'idx_saved_sticker_packs_user_added' }
  );

  const favoriteStickers = database.collection<UserFavoriteStickerDocument>('user_favorite_stickers');
  await favoriteStickers.createIndex(
    { userId: 1, stickerId: 1 },
    { unique: true, name: 'idx_favorite_stickers_user_sticker_unique' }
  );
  await favoriteStickers.createIndex(
    { userId: 1, createdAt: -1 },
    { name: 'idx_favorite_stickers_user_created' }
  );

  // V6-4: Contact sync uploads, invites, and referrals
  const contactsUploads = database.collection<ContactsUploadDocument>('contacts_uploads');
  await contactsUploads.createIndex(
    { userId: 1, uploadedAt: -1 },
    { name: 'idx_contacts_uploads_userId_uploadedAt' }
  );
  await contactsUploads.createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0, name: 'idx_contacts_uploads_expiresAt_ttl' }
  );

  const invites = database.collection<InviteDocument>('invites');
  await invites.createIndex(
    { inviterId: 1, createdAt: -1 },
    { name: 'idx_invites_inviterId_createdAt' }
  );
  await invites.createIndex(
    { inviteCode: 1 },
    { unique: true, name: 'idx_invites_inviteCode_unique' }
  );
  await invites.createIndex({ email: 1 }, { name: 'idx_invites_email' });

  const referrals = database.collection<ReferralDocument>('referrals');
  await referrals.createIndex(
    { inviteeId: 1 },
    { unique: true, name: 'idx_referrals_inviteeId_unique' }
  );
  await referrals.createIndex(
    { inviterId: 1, acceptedAt: -1 },
    { name: 'idx_referrals_inviterId_acceptedAt' }
  );

  // V6-5: Location sharing & profile locations
  const locationShares = database.collection<LocationShareDocument>('location_shares');
  await locationShares.createIndex(
    { ownerId: 1, createdAt: -1 },
    { name: 'idx_location_shares_ownerId_createdAt' }
  );
  await locationShares.createIndex(
    { conversationId: 1, liveUntil: 1 },
    { name: 'idx_location_shares_conversationId_liveUntil' }
  );
  await locationShares.createIndex(
    { liveUntil: 1 },
    { name: 'idx_location_shares_liveUntil' }
  );

  const profileLocations = database.collection<ProfileLocationDocument>('profile_locations');
  await profileLocations.createIndex(
    { userId: 1 },
    { unique: true, name: 'idx_profile_locations_userId_unique' }
  );
  await profileLocations.createIndex(
    { visible: 1, updatedAt: -1 },
    { name: 'idx_profile_locations_visible_updatedAt' }
  );

  // V6-6: Live streaming
  const liveStreams = database.collection<LiveStreamDocument>('live_streams');
  await liveStreams.createIndex(
    { hostId: 1, createdAt: -1 },
    { name: 'idx_live_streams_hostId_createdAt' }
  );
  await liveStreams.createIndex(
    { status: 1, startedAt: -1 },
    { name: 'idx_live_streams_status_startedAt' }
  );
  await liveStreams.createIndex(
    { status: 1, category: 1, startedAt: -1 },
    { name: 'idx_live_streams_status_category_startedAt' }
  );
  await liveStreams.createIndex(
    { roomName: 1 },
    { name: 'idx_live_streams_roomName' }
  );

  const liveStreamViewers = database.collection<LiveStreamViewerDocument>('live_stream_viewers');
  await liveStreamViewers.createIndex(
    { joinedAt: 1 },
    { expireAfterSeconds: 30 * 24 * 60 * 60, name: 'ttl_live_stream_viewers_30d' }
  );
  await liveStreamViewers.createIndex(
    { streamId: 1, joinedAt: -1 },
    { name: 'idx_live_stream_viewers_streamId_joinedAt' }
  );

  const liveStreamMessages = database.collection<LiveStreamMessageDocument>('live_stream_messages');
  await liveStreamMessages.createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: 7 * 24 * 60 * 60, name: 'ttl_live_stream_messages_7d' }
  );
  await liveStreamMessages.createIndex(
    { streamId: 1, createdAt: -1 },
    { name: 'idx_live_stream_messages_streamId_createdAt' }
  );

  // E2E-1: Signal protocol user/device public key bundles
  const userKeys = database.collection<UserKeyDocument>('user_keys');
  await userKeys.createIndex(
    { userId: 1, deviceId: 1 },
    { unique: true, name: 'idx_user_keys_userId_deviceId_unique' }
  );
  await userKeys.createIndex({ userId: 1 }, { name: 'idx_user_keys_userId' });
}

export function getDb(): Db {
  if (!db) {
    throw new Error('MongoDB not initialized. Call connectMongo() first.');
  }
  return db;
}

export function getProfilesCollection(dbInstance?: Db): Collection<ProfileDocument> {
  return (dbInstance ?? getDb()).collection<ProfileDocument>('profiles');
}

export function getVerificationRequestsCollection(
  dbInstance?: Db
): Collection<VerificationRequestDocument> {
  return (dbInstance ?? getDb()).collection<VerificationRequestDocument>('verification_requests');
}

export function getHashtagFollowsCollection(
  dbInstance?: Db
): Collection<HashtagFollowDocument> {
  return (dbInstance ?? getDb()).collection<HashtagFollowDocument>('hashtag_follows');
}

export function getBannedHashtagsCollection(
  dbInstance?: Db
): Collection<BannedHashtagDocument> {
  return (dbInstance ?? getDb()).collection<BannedHashtagDocument>('banned_hashtags');
}

export function getModerationQueueCollection(
  dbInstance?: Db
): Collection<ModerationQueueDocument> {
  return (dbInstance ?? getDb()).collection<ModerationQueueDocument>('moderation_queue');
}

export function getFollowRequestsCollection(
  dbInstance?: Db
): Collection<FollowRequestDocument> {
  const targetDb = dbInstance ?? db;
  if (!targetDb) {
    return {
      find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }), toArray: async () => [] }),
      findOne: async () => null,
      insertOne: async () => ({ insertedId: '' }),
      deleteOne: async () => ({ deletedCount: 0 }),
    } as any;
  }
  return targetDb.collection<FollowRequestDocument>('follow_requests');
}

export function getMongoClient(): MongoClient {
  if (!client) {
    throw new Error('MongoClient not initialized. Call connectMongo() first.');
  }
  return client;
}

export function getPostsCollection(dbInstance?: Db): Collection<PostDocument> {
  return (dbInstance ?? getDb()).collection<PostDocument>('posts');
}

export function getPostLikesCollection(dbInstance?: Db): Collection<PostLikeDocument> {
  return (dbInstance ?? getDb()).collection<PostLikeDocument>('post_likes');
}

export function getCommentsCollection(dbInstance?: Db): Collection<CommentDocument> {
  return (dbInstance ?? getDb()).collection<CommentDocument>('comments');
}

export function getCommentLikesCollection(dbInstance?: Db): Collection<CommentLikeDocument> {
  return (dbInstance ?? getDb()).collection<CommentLikeDocument>('comment_likes');
}

export function getFollowsCollection(dbInstance?: Db): Collection<FollowDocument> {
  const targetDb = dbInstance ?? db;
  if (!targetDb) {
    return {
      find: () => ({ toArray: async () => [] }),
      findOne: async () => null,
      updateOne: async () => ({ upsertedCount: 0 }),
      deleteOne: async () => ({ deletedCount: 0 }),
    } as any;
  }
  return targetDb.collection<FollowDocument>('follows');
}

export function getReportsCollection(dbInstance?: Db): Collection<ReportDocument> {
  return (dbInstance ?? getDb()).collection<ReportDocument>('reports');
}

export function getAdminActionsCollection(dbInstance?: Db): Collection<AdminActionDocument> {
  return (dbInstance ?? getDb()).collection<AdminActionDocument>('admin_actions');
}

export function getStoriesCollection(dbInstance?: Db): Collection<StoryDocument> {
  return (dbInstance ?? getDb()).collection<StoryDocument>('stories');
}

export function getReelsCollection(dbInstance?: Db): Collection<ReelDocument> {
  return (dbInstance ?? getDb()).collection<ReelDocument>('reels');
}

export function getReelLikesCollection(dbInstance?: Db): Collection<ReelLikeDocument> {
  return (dbInstance ?? getDb()).collection<ReelLikeDocument>('reel_likes');
}

export function getHashtagsCollection(dbInstance?: Db): Collection<HashtagDocument> {
  return (dbInstance ?? getDb()).collection<HashtagDocument>('hashtags');
}

export function getSavedPostsCollection(dbInstance?: Db): Collection<SavedPostDocument> {
  return (dbInstance ?? getDb()).collection<SavedPostDocument>('saved_posts');
}

export function getSavedReelsCollection(dbInstance?: Db): Collection<SavedReelDocument> {
  return (dbInstance ?? getDb()).collection<SavedReelDocument>('saved_reels');
}

export function getSavedCommentsCollection(dbInstance?: Db): Collection<SavedCommentDocument> {
  return (dbInstance ?? getDb()).collection<SavedCommentDocument>('saved_comments');
}

export function getImpressionsCollection(dbInstance?: Db): Collection<ImpressionDocument> {
  return (dbInstance ?? getDb()).collection<ImpressionDocument>('impressions');
}

export function getContentViewsCollection(dbInstance?: Db): Collection<ContentViewDocument> {
  return (dbInstance ?? getDb()).collection<ContentViewDocument>('content_views');
}

export function getProfileVisitsCollection(dbInstance?: Db): Collection<ProfileVisitDocument> {
  return (dbInstance ?? getDb()).collection<ProfileVisitDocument>('profile_visits');
}

export function getFollowSourcesCollection(dbInstance?: Db): Collection<FollowSourceDocument> {
  return (dbInstance ?? getDb()).collection<FollowSourceDocument>('follow_sources');
}

export function getUnfollowEventsCollection(dbInstance?: Db): Collection<UnfollowEventDocument> {
  return (dbInstance ?? getDb()).collection<UnfollowEventDocument>('unfollow_events');
}

export function getShareEventsCollection(dbInstance?: Db): Collection<ShareEventDocument> {
  return (dbInstance ?? getDb()).collection<ShareEventDocument>('share_events');
}

export function getAnalyticsDailyCollection(dbInstance?: Db): Collection<AnalyticsDailyDocument> {
  return (dbInstance ?? getDb()).collection<AnalyticsDailyDocument>('analytics_daily');
}

export function getCreatorDailyStatsCollection(dbInstance?: Db): Collection<CreatorDailyStatsDocument> {
  return (dbInstance ?? getDb()).collection<CreatorDailyStatsDocument>('creator_daily_stats');
}

export function getCommentReactionsCollection(dbInstance?: Db): Collection<CommentReactionDocument> {
  return (dbInstance ?? getDb()).collection<CommentReactionDocument>('comment_reactions');
}

export function getCommentThreadDepthCollection(dbInstance?: Db): Collection<CommentThreadDepthDocument> {
  return (dbInstance ?? getDb()).collection<CommentThreadDepthDocument>('comment_thread_depth');
}

export function getEngagementEventsCollection(dbInstance?: Db): Collection<EngagementEventDocument> {
  return (dbInstance ?? getDb()).collection<EngagementEventDocument>('engagement_events');
}

export function getPlatformDailyStatsCollection(dbInstance?: Db): Collection<PlatformDailyStatsDocument> {
  return (dbInstance ?? getDb()).collection<PlatformDailyStatsDocument>('platform_daily_stats');
}

export function getReportSchedulesCollection(dbInstance?: Db): Collection<ReportScheduleDocument> {
  return (dbInstance ?? getDb()).collection<ReportScheduleDocument>('report_schedules');
}

export function getStickerPacksCollection(dbInstance?: Db): Collection<StickerPackDocument> {
  return (dbInstance ?? getDb()).collection<StickerPackDocument>('sticker_packs');
}

export function getStickersCollection(dbInstance?: Db): Collection<StickerDocument> {
  return (dbInstance ?? getDb()).collection<StickerDocument>('stickers');
}

export function getUserSavedStickerPacksCollection(
  dbInstance?: Db
): Collection<UserSavedStickerPackDocument> {
  return (dbInstance ?? getDb()).collection<UserSavedStickerPackDocument>('user_saved_sticker_packs');
}

export function getUserFavoriteStickersCollection(
  dbInstance?: Db
): Collection<UserFavoriteStickerDocument> {
  return (dbInstance ?? getDb()).collection<UserFavoriteStickerDocument>('user_favorite_stickers');
}

export function getContactsUploadsCollection(dbInstance?: Db): Collection<ContactsUploadDocument> {
  return (dbInstance ?? getDb()).collection<ContactsUploadDocument>('contacts_uploads');
}

export function getInvitesCollection(dbInstance?: Db): Collection<InviteDocument> {
  return (dbInstance ?? getDb()).collection<InviteDocument>('invites');
}

export function getReferralsCollection(dbInstance?: Db): Collection<ReferralDocument> {
  return (dbInstance ?? getDb()).collection<ReferralDocument>('referrals');
}

export function getLocationSharesCollection(dbInstance?: Db): Collection<LocationShareDocument> {
  return (dbInstance ?? getDb()).collection<LocationShareDocument>('location_shares');
}

export function getProfileLocationsCollection(dbInstance?: Db): Collection<ProfileLocationDocument> {
  return (dbInstance ?? getDb()).collection<ProfileLocationDocument>('profile_locations');
}

export function getLiveStreamsCollection(dbInstance?: Db): Collection<LiveStreamDocument> {
  return (dbInstance ?? getDb()).collection<LiveStreamDocument>('live_streams');
}

export function getLiveStreamViewersCollection(
  dbInstance?: Db
): Collection<LiveStreamViewerDocument> {
  return (dbInstance ?? getDb()).collection<LiveStreamViewerDocument>('live_stream_viewers');
}

export function getLiveStreamMessagesCollection(
  dbInstance?: Db
): Collection<LiveStreamMessageDocument> {
  return (dbInstance ?? getDb()).collection<LiveStreamMessageDocument>('live_stream_messages');
}

export function getUserKeysCollection(dbInstance?: Db): Collection<UserKeyDocument> {
  return (dbInstance ?? getDb()).collection<UserKeyDocument>('user_keys');
}

export async function runInTransaction<T>(
  customClient: MongoClient | undefined,
  fn: (session?: ClientSession) => Promise<T>
): Promise<T> {
  const c = customClient ?? getMongoClient();
  const topologyType = (c as any).topology?.description?.type;
  const isReplicaSetOrSharded =
    topologyType === 'ReplicaSetWithPrimary' ||
    topologyType === 'ReplicaSetNoPrimary' ||
    topologyType === 'Sharded';

  if (!isReplicaSetOrSharded) {
    return await fn(undefined);
  }

  const session = c.startSession();
  try {
    let result: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result!;
  } catch (err: any) {
    if (
      err?.message?.includes('replica set') ||
      err?.message?.includes('Transaction numbers are only allowed') ||
      err?.message?.includes('does not support retryable writes') ||
      err?.originalError?.message?.includes('Transaction numbers')
    ) {
      return await fn(undefined);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export async function isMongoHealthy(): Promise<boolean> {
  try {
    if (!db) return false;
    await db.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}
