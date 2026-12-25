import crypto from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../../auth/hook.js';
import { getDb, getProfilesCollection } from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { AppError, BadRequestError, NotFoundError } from '../../utils/errors.js';

const PLAN_IDS = ['free', 'crystel_lite', 'crystel'] as const;
type PlanId = (typeof PLAN_IDS)[number];

interface PlanSummary {
  id: PlanId;
  enabled: boolean;
  highlighted: boolean;
  sortOrder: number;
  name: string;
  tagline: string;
  badgeLabel: string;
  badgeColor: string;
  monthlyPriceInr: number;
  yearlyPriceInr: number;
  monthlyPriceUsd: number;
  yearlyPriceUsd: number;
  trialDays: number;
  features: string[];
  limits: Record<string, any>;
}

const DEFAULT_PLANS: Record<PlanId, PlanSummary> = {
  free: {
    id: 'free',
    enabled: true,
    highlighted: false,
    sortOrder: 0,
    name: 'Free',
    tagline: 'Everything you need to chat, join spaces, and post.',
    badgeLabel: '',
    badgeColor: '#71717a',
    monthlyPriceInr: 0,
    yearlyPriceInr: 0,
    monthlyPriceUsd: 0,
    yearlyPriceUsd: 0,
    trialDays: 0,
    features: [
      'Up to 25 MB file uploads',
      'Standard 720p 30fps screen share',
      'Join up to 25 spaces',
      'Up to 60s reels',
    ],
    limits: {
      maxFileUploadMb: 25,
      maxStreamQuality: '720p',
      maxStreamFps: 30,
      includedBoosts: 0,
      boostDiscountPct: 0,
      zenuxsDriveBoostGb: 0,
    },
  },
  crystel_lite: {
    id: 'crystel_lite',
    enabled: true,
    highlighted: false,
    sortOrder: 1,
    name: 'Crystel Lite',
    tagline: 'Essential perks, bigger uploads, and custom emojis.',
    badgeLabel: 'LITE',
    badgeColor: '#38bdf8',
    monthlyPriceInr: 149,
    yearlyPriceInr: 1490,
    monthlyPriceUsd: 1.99,
    yearlyPriceUsd: 19.99,
    trialDays: 0,
    features: [
      'Custom emojis anywhere',
      '50 MB uploads in chat & spaces',
      'Crystel Lite profile badge',
      '1080p 30fps screen share',
      '+25 GB Zenuxs Drive storage boost',
    ],
    limits: {
      maxFileUploadMb: 50,
      maxStreamQuality: '1080p',
      maxStreamFps: 30,
      includedBoosts: 0,
      boostDiscountPct: 10,
      zenuxsDriveBoostGb: 25,
    },
  },
  crystel: {
    id: 'crystel',
    enabled: true,
    highlighted: true,
    sortOrder: 2,
    name: 'Crystel',
    tagline: 'Full Nebron experience with 4K streaming, boosts & Drive storage.',
    badgeLabel: 'CRYSTEL',
    badgeColor: '#a855f7',
    monthlyPriceInr: 349,
    yearlyPriceInr: 3490,
    monthlyPriceUsd: 4.99,
    yearlyPriceUsd: 49.99,
    trialDays: 7,
    features: [
      '500 MB file & video uploads',
      '4K 60fps screen share & HD audio',
      'Animated avatar, banner & profile theme',
      '2 included Space Boosts + 30% extra off',
      '+100 GB Zenuxs Drive storage boost',
    ],
    limits: {
      maxFileUploadMb: 500,
      maxStreamQuality: '4k',
      maxStreamFps: 60,
      includedBoosts: 2,
      boostDiscountPct: 30,
      zenuxsDriveBoostGb: 100,
    },
  },
};

function mergePlan(id: PlanId, partial: any): PlanSummary {
  const base = DEFAULT_PLANS[id];
  if (!partial || typeof partial !== 'object') return base;
  return {
    ...base,
    ...partial,
    id,
    limits: {
      ...base.limits,
      ...(partial.limits && typeof partial.limits === 'object' ? partial.limits : {}),
    },
  };
}

async function loadPlans(): Promise<PlanSummary[]> {
  try {
    const raw = await getRedisClient().get('platform:plans');
    if (raw) {
      const arr = JSON.parse(raw) as any[];
      if (Array.isArray(arr) && arr.length > 0) {
        const byId = new Map(arr.map((p) => [String(p.id), p]));
        return PLAN_IDS.map((id) => mergePlan(id, byId.get(id))).sort((a, b) => a.sortOrder - b.sortOrder);
      }
    }
  } catch {
    // Fall back to Mongo
  }
  const db = getDb();
  const docs = await db.collection('premium_plans').find({}).toArray();
  const byId = new Map(docs.map((d) => [String(d._id), d.data]));
  return PLAN_IDS.map((id) => mergePlan(id, byId.get(id))).sort((a, b) => a.sortOrder - b.sortOrder);
}

function getZenuxsConfig() {
  const baseUrl = (process.env.ZENUXS_ACCOUNT_URL || 'https://api.auth.zenuxs.in').trim().replace(/\/+$/, '');
  const secret = (process.env.ZENUXS_HMAC_SECRET || '').trim();
  return { baseUrl, secret };
}

async function callZenuxsInternal(
  path: string,
  subjectEmail: string,
  bodyObj: Record<string, unknown>
): Promise<{ status: number; ok: boolean; data: any }> {
  const { baseUrl, secret } = getZenuxsConfig();
  if (!baseUrl || !secret) {
    return { status: 503, ok: false, data: { error: 'zenuxs_wallet_not_configured' } };
  }
  const bodyStr = JSON.stringify(bodyObj);
  const ts = String(Math.floor(Date.now() / 1000));
  const bodyHash = crypto.createHash('sha256').update(bodyStr).digest('hex');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`nebron\n${ts}\n${subjectEmail}\n${bodyHash}`)
    .digest('hex');

  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Zenuxs-Service': 'nebron',
      'X-Zenuxs-Timestamp': ts,
      'X-Zenuxs-User': subjectEmail,
      'X-Zenuxs-Signature': sig,
    },
    body: bodyStr,
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

const purchaseSchema = z.object({
  planId: z.enum(['crystel_lite', 'crystel']),
  billingCycle: z.enum(['monthly', 'yearly']),
});

export const plansRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // GET /plans — Public customizable plans catalog (includes Zenuxs Drive boost & Space boosts)
  app.get('/plans', async (_request, reply) => {
    const plans = await loadPlans();
    return reply.send({
      plans: plans.filter((p) => p.enabled),
    });
  });

  // GET /plans/me — Active subscription + live Zenuxs Hub Wallet balance
  app.get('/plans/me', { preHandler: [authenticateRequest] }, async (request, reply) => {
    const userId = request.user.userId;
    const db = getDb();
    const [profile, sub, plans] = await Promise.all([
      getProfilesCollection().findOne({ userId }),
      db.collection('user_subscriptions').findOne({ userId }),
      loadPlans(),
    ]);

    const email = (profile?.email || request.user.email || '').trim().toLowerCase();
    const now = new Date();
    const isActive =
      sub &&
      sub.status === 'active' &&
      (!sub.expiresAt || new Date(sub.expiresAt) > now);
    const activePlanId: PlanId = isActive ? (sub.planId as PlanId) : 'free';
    const activePlan = plans.find((p) => p.id === activePlanId) || DEFAULT_PLANS.free;

    let wallet: { connected: boolean; balance: number; currency: string; error?: string } = {
      connected: false,
      balance: 0,
      currency: 'INR',
    };
    if (email) {
      try {
        const res = await callZenuxsInternal('/internal/wallet/balance', email, { email });
        if (res.ok) {
          wallet = {
            connected: true,
            balance: Number(res.data?.balance ?? 0),
            currency: String(res.data?.currency || 'INR'),
          };
        } else {
          wallet.error = String(res.data?.error || 'wallet_unavailable');
        }
      } catch {
        wallet.error = 'wallet_unreachable';
      }
    }

    return reply.send({
      planId: activePlanId,
      planName: activePlan.name,
      badgeLabel: activePlan.badgeLabel,
      badgeColor: activePlan.badgeColor,
      billingCycle: isActive ? sub.billingCycle : null,
      expiresAt: isActive && sub.expiresAt ? new Date(sub.expiresAt).toISOString() : null,
      driveBoostGb: Number(activePlan.limits?.zenuxsDriveBoostGb ?? 0),
      includedBoosts: Number(activePlan.limits?.includedBoosts ?? 0),
      wallet,
      plans: plans.filter((p) => p.enabled),
    });
  });

  // POST /plans/purchase — Atomic in-app purchase using Zenuxs Hub Wallet money
  app.post('/plans/purchase', { preHandler: [authenticateRequest] }, async (request, reply) => {
    const parsed = purchaseSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new BadRequestError('Invalid planId or billingCycle', 'invalid_payload');
    }

    const { planId, billingCycle } = parsed.data;
    const userId = request.user.userId;
    const profile = await getProfilesCollection().findOne({ userId });
    if (!profile) {
      throw new NotFoundError('Profile not found', 'profile_not_found');
    }

    const email = (profile.email || request.user.email || '').trim().toLowerCase();
    if (!email) {
      throw new BadRequestError(
        'Your account is not linked to a Zenuxs Hub email. Please sign in with Zenuxs.',
        'zenuxs_not_linked'
      );
    }

    const plans = await loadPlans();
    const plan = plans.find((p) => p.id === planId);
    if (!plan || !plan.enabled) {
      throw new NotFoundError('Plan is not available', 'plan_not_found');
    }

    const amount = Number(billingCycle === 'yearly' ? plan.yearlyPriceInr : plan.monthlyPriceInr);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestError('Plan price is invalid', 'invalid_price');
    }

    const durationDays = billingCycle === 'yearly' ? 365 : 30;
    const referenceId = `nebron_${planId}_${billingCycle}_${userId}_${Math.floor(Date.now() / 10_000)}`;

    let walletBalance = 0;
    let currency = 'INR';
    let transaction: any = null;

    if (amount > 0) {
      let debitRes;
      try {
        debitRes = await callZenuxsInternal('/internal/wallet/debit', email, {
          email,
          amount,
          service: 'hub',
          description: `Nebron ${plan.name} (${billingCycle})`,
          referenceId,
          metadata: {
            app: 'nebron',
            planId,
            billingCycle,
            durationDays,
            driveBoostGb: Number(plan.limits?.zenuxsDriveBoostGb ?? 0),
          },
        });
      } catch {
        throw new AppError(502, 'wallet_unreachable', 'Could not reach Zenuxs Hub Wallet. Please try again.');
      }

      if (debitRes.status === 402 || debitRes.data?.code === 'INSUFFICIENT_BALANCE') {
        throw new AppError(
          402,
          'insufficient_balance',
          debitRes.data?.error || `Insufficient Zenuxs Wallet balance for ₹${amount}.`
        );
      }
      if (!debitRes.ok) {
        throw new AppError(
          502,
          'wallet_debit_failed',
          debitRes.data?.error || 'Zenuxs Hub Wallet payment failed.'
        );
      }
      walletBalance = Number(debitRes.data?.balance ?? 0);
      currency = String(debitRes.data?.currency || 'INR');
      transaction = debitRes.data?.transaction || null;
    }

    const db = getDb();
    const existingSub = await db.collection('user_subscriptions').findOne({ userId });
    const now = new Date();
    // Extend from current expiry if renewing the same plan
    const baseMs =
      existingSub &&
      existingSub.status === 'active' &&
      existingSub.planId === planId &&
      existingSub.expiresAt &&
      new Date(existingSub.expiresAt).getTime() > now.getTime()
        ? new Date(existingSub.expiresAt).getTime()
        : now.getTime();
    const expiresAt = new Date(baseMs + durationDays * 86_400_000);
    const driveBoostGb = Number(plan.limits?.zenuxsDriveBoostGb ?? 0);
    const includedBoosts = Number(plan.limits?.includedBoosts ?? 0);

    await db.collection('user_subscriptions').updateOne(
      { userId },
      {
        $set: {
          userId,
          planId,
          billingCycle,
          status: 'active',
          paymentMethod: 'zenuxs_wallet',
          amountPaidInr: amount,
          referenceId,
          driveBoostGb,
          includedBoosts,
          startedAt: existingSub?.startedAt || now,
          expiresAt,
          updatedAt: now,
        },
      },
      { upsert: true }
    );

    await getProfilesCollection().updateOne(
      { userId },
      {
        $set: {
          premiumPlan: planId,
          premiumUntil: expiresAt,
          premiumBadgeLabel: plan.badgeLabel || (planId === 'crystel' ? 'CRYSTEL' : 'LITE'),
          premiumBadgeColor: plan.badgeColor || (planId === 'crystel' ? '#a855f7' : '#38bdf8'),
          driveBoostGb,
          includedBoosts,
          updatedAt: now,
        },
      }
    );

    await getRedisClient()
      .set(
        `user:plan:${userId}`,
        JSON.stringify({ planId, expiresAt: expiresAt.toISOString(), driveBoostGb, includedBoosts }),
        'EX',
        300
      )
      .catch(() => undefined);

    // Best-effort activate Zenuxs Drive storage boost in zenuxs-account
    let driveBoostSynced = false;
    if (driveBoostGb > 0) {
      try {
        const boostRes = await callZenuxsInternal('/internal/quota/set-boost', email, {
          email,
          boostGb: driveBoostGb,
          source: `nebron_${planId}`,
          expiresAt: expiresAt.toISOString(),
        });
        driveBoostSynced = boostRes.ok;
      } catch {
        // Non-fatal: subscription is active; Drive boost can be re-synced
      }
    }

    return reply.send({
      ok: true,
      planId,
      planName: plan.name,
      billingCycle,
      amountPaid: amount,
      currency,
      walletBalance,
      expiresAt: expiresAt.toISOString(),
      driveBoostGb,
      driveBoostSynced,
      includedBoosts,
      transaction,
    });
  });
};
