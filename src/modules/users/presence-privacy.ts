import { getRedisClient } from '../../db/redis.js';
import type { PresenceVisibility } from '../../db/mongo.js';

export type EffectivePresenceState =
  | 'active'
  | 'away'
  | 'focus'
  | 'hidden'
  | 'offline';

const VALID_STATES = new Set<EffectivePresenceState>([
  'active',
  'away',
  'focus',
  'hidden',
  'offline',
]);

export async function getRawPresenceState(
  userId: string
): Promise<EffectivePresenceState> {
  try {
    const raw = await getRedisClient().get(`presence:state:${userId}`);
    if (!raw) return 'offline';
    const normalized = raw === 'online' ? 'active' : raw;
    return VALID_STATES.has(normalized as EffectivePresenceState)
      ? (normalized as EffectivePresenceState)
      : 'offline';
  } catch {
    return 'offline';
  }
}

export async function resolveProfilePresence(params: {
  targetUserId: string;
  viewerId?: string | null;
  presenceVisibility?: PresenceVisibility | null;
  isBlocked?: boolean;
  isFollowingViewer?: boolean;
  isFollowedByViewer?: boolean;
}): Promise<EffectivePresenceState> {
  const {
    targetUserId,
    viewerId,
    presenceVisibility,
    isBlocked = false,
    isFollowingViewer = false,
    isFollowedByViewer = false,
  } = params;

  const rawState = await getRawPresenceState(targetUserId);

  // Self-view always sees the true status
  if (viewerId && viewerId === targetUserId) {
    return rawState;
  }

  // Blocked users always see offline
  if (isBlocked) {
    return 'offline';
  }

  // Hidden status always appears offline to everyone else
  if (rawState === 'hidden') {
    return 'offline';
  }

  const policy: PresenceVisibility = presenceVisibility || 'everyone';
  switch (policy) {
    case 'everyone':
      return rawState;
    case 'followers':
      return isFollowedByViewer ? rawState : 'offline';
    case 'mutuals':
      return isFollowedByViewer && isFollowingViewer ? rawState : 'offline';
    case 'nobody':
    default:
      return 'offline';
  }
}
