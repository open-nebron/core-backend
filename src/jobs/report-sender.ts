import type { Db } from 'mongodb';
import { env } from '../config/env.js';
import {
  getDb,
  getProfilesCollection,
  getReportSchedulesCollection,
  type ReportScheduleDayOfWeek,
  type ReportScheduleDocument,
} from '../db/mongo.js';
import { AnalyticsService } from '../modules/analytics/analytics.service.js';

const REPORT_SENDER_INTERVAL_MS = 60 * 60 * 1000; // Hourly
let reportSenderTimer: NodeJS.Timeout | null = null;

const WEEKDAY_MAP: Record<string, ReportScheduleDayOfWeek> = {
  mon: 'mon',
  tue: 'tue',
  wed: 'wed',
  thu: 'thu',
  fri: 'fri',
  sat: 'sat',
  sun: 'sun',
};

export interface LocalScheduleClock {
  dayOfWeek: ReportScheduleDayOfWeek;
  dayOfMonth: number;
  hourSlot: string; // 'HH:00'
  dateKey: string; // 'YYYY-MM-DD'
  monthKey: string; // 'YYYY-MM'
  weekKey: string; // Monday UTC/local anchor 'YYYY-MM-DD'
}

/**
 * Extracts local calendar date, weekday, dayOfMonth, hour slot (`HH:00`), and period keys
 * for a schedule's IANA timezone without third-party timezone libraries.
 */
export function getLocalScheduleClock(now: Date, timeZone: string): LocalScheduleClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const lookup: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') lookup[p.type] = p.value;
  }

  const year = Number(lookup.year);
  const month = Number(lookup.month);
  const day = Number(lookup.day);
  const rawHour = Number(lookup.hour) % 24;
  const weekdayShort = (lookup.weekday || 'mon').toLowerCase().slice(0, 3);
  const dayOfWeek = WEEKDAY_MAP[weekdayShort] ?? 'mon';

  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;

  const dUtc = new Date(Date.UTC(year, month - 1, day));
  const offsetToMon = (dUtc.getUTCDay() + 6) % 7;
  const mon = new Date(dUtc.getTime() - offsetToMon * 86_400_000);
  const weekKey = mon.toISOString().slice(0, 10);

  return {
    dayOfWeek,
    dayOfMonth: day,
    hourSlot: `${String(rawHour).padStart(2, '0')}:00`,
    dateKey,
    monthKey,
    weekKey,
  };
}

/**
 * Determines whether a schedule is due at `now` and has not already been dispatched in the same period.
 */
export function isScheduleDueNow(schedule: ReportScheduleDocument, now: Date): boolean {
  if (!schedule.active) return false;
  let clock: LocalScheduleClock;
  try {
    clock = getLocalScheduleClock(now, schedule.timezone);
  } catch {
    return false;
  }

  if (clock.hourSlot !== schedule.timeOfDay) {
    return false;
  }

  if (schedule.scheduleType === 'weekly') {
    if (schedule.dayOfWeek !== clock.dayOfWeek) return false;
    if (schedule.lastSentAt) {
      const prevClock = getLocalScheduleClock(new Date(schedule.lastSentAt), schedule.timezone);
      if (prevClock.weekKey === clock.weekKey) return false;
    }
    return true;
  }

  if (schedule.dayOfMonth !== clock.dayOfMonth) return false;
  if (schedule.lastSentAt) {
    const prevClock = getLocalScheduleClock(new Date(schedule.lastSentAt), schedule.timezone);
    if (prevClock.monthKey === clock.monthKey) return false;
  }
  return true;
}

export interface RunScheduledReportsOptions {
  db?: Db;
  now?: Date;
  fetchFn?: typeof fetch;
  resendApiKey?: string;
}

export interface RunScheduledReportsResult {
  checked: number;
  sent: number;
  skippedNoApiKey: number;
  errors: string[];
}

/**
 * Evaluates active scheduled reports and dispatches due PDF summary emails via Resend.
 * Idempotent per schedule period (weekly/monthly); updates `lastSentAt` even when `RESEND_API_KEY` is blank.
 */
export async function runScheduledReports(
  options: RunScheduledReportsOptions = {}
): Promise<RunScheduledReportsResult> {
  const database = options.db ?? getDb();
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchFn ?? fetch;
  const apiKey = options.resendApiKey !== undefined ? options.resendApiKey : env.RESEND_API_KEY;

  const col = getReportSchedulesCollection(database);
  const activeSchedules = await col.find({ active: true }).toArray();
  const analyticsSvc = new AnalyticsService(database);

  let sent = 0;
  let skippedNoApiKey = 0;
  const errors: string[] = [];

  for (const schedule of activeSchedules) {
    if (!isScheduleDueNow(schedule, now)) continue;

    const period = schedule.scheduleType === 'monthly' ? '30d' : '7d';
    try {
      const [overview, { pdfBuffer, filename }, profile] = await Promise.all([
        analyticsSvc.getOverview(schedule.userId, period),
        analyticsSvc.exportCreatorPdf(schedule.userId, { period }),
        getProfilesCollection(database).findOne({ userId: schedule.userId }),
      ]);

      const subject =
        schedule.scheduleType === 'monthly'
          ? 'Your monthly Nebron analytics'
          : 'Your weekly Nebron analytics';

      const totalEng =
        overview.engagement.likes +
        overview.engagement.comments +
        overview.engagement.shares +
        overview.engagement.saves;
      const summaryLine = `Followers: ${overview.followers.total} (+${overview.followers.gained}), Impressions: ${overview.engagement.impressions}, Engagements: ${totalEng}`;

      const html = `
        <div style="font-family: sans-serif; color: #111827; max-width: 600px;">
          <h2>${subject}</h2>
          <p>Hi @${profile?.username ?? 'creator'}, here is your ${schedule.scheduleType} Nebron analytics digest:</p>
          <ul>
            <li><strong>Followers:</strong> ${overview.followers.total} (+${overview.followers.gained} in period)</li>
            <li><strong>Profile Visits:</strong> ${overview.profileVisits}</li>
            <li><strong>Impressions / Reach:</strong> ${overview.engagement.impressions} / ${overview.engagement.reach}</li>
            <li><strong>Total Engagements:</strong> ${totalEng} (${overview.engagement.likes} likes, ${overview.engagement.comments} comments, ${overview.engagement.shares} shares, ${overview.engagement.saves} saves)</li>
          </ul>
          <p>Your detailed 4-page PDF report is attached.</p>
        </div>
      `;

      if (apiKey) {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: 'analytics@nebron.com',
            to: schedule.email,
            subject,
            html,
            attachments: [
              {
                filename,
                content: pdfBuffer.toString('base64'),
              },
            ],
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Resend HTTP ${res.status}`);
        }
        sent++;
      } else {
        console.warn(
          `[ReportSender] RESEND_API_KEY not configured; skipping email delivery for schedule ${schedule._id?.toString()} (${schedule.email})`
        );
        skippedNoApiKey++;
      }

      await col.updateOne(
        { _id: schedule._id },
        {
          $set: {
            lastSentAt: now,
            lastReportSummary: summaryLine,
            updatedAt: now,
          },
        }
      );
    } catch (err: any) {
      errors.push(`Schedule ${schedule._id?.toString()}: ${err?.message || String(err)}`);
    }
  }

  return {
    checked: activeSchedules.length,
    sent,
    skippedNoApiKey,
    errors,
  };
}

export function startReportSenderScheduler(): void {
  if (reportSenderTimer) return;
  reportSenderTimer = setInterval(async () => {
    try {
      const res = await runScheduledReports();
      if (res.sent > 0 || res.skippedNoApiKey > 0 || res.errors.length > 0) {
        console.log(
          `[ReportSender] checked=${res.checked}, sent=${res.sent}, skipped=${res.skippedNoApiKey}, errors=${res.errors.length}`
        );
      }
    } catch (err: any) {
      console.error('[ReportSender] Scheduled report job failed:', err?.message || err);
    }
  }, REPORT_SENDER_INTERVAL_MS);

  if (typeof reportSenderTimer.unref === 'function') {
    reportSenderTimer.unref();
  }
}

export function stopReportSenderScheduler(): void {
  if (reportSenderTimer) {
    clearInterval(reportSenderTimer);
    reportSenderTimer = null;
  }
}
