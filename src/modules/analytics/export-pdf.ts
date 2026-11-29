import crypto from 'node:crypto';
import * as jose from 'jose';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { getRedisClient } from '../../db/redis.js';
import type {
  OverviewMetricsResponse,
  PostAnalyticsRow,
  ReelAnalyticsRow,
  StoryAnalyticsRow,
} from './analytics.service.js';

function getPrintSecret(): Uint8Array {
  return crypto.createHash('sha256').update(`${env.INTERNAL_TOKEN}:analytics-print`).digest();
}

export interface PrintTokenPayload {
  userId: string;
  period: string;
  from?: string;
  to?: string;
  jti: string;
}

/**
 * Issues a signed 60s-TTL JWT print token bound to a specific user and optional date range.
 */
export async function issueAnalyticsPrintToken(
  userId: string,
  params: { period?: string; from?: string; to?: string },
  redisClient?: Redis
): Promise<{ token: string; expiresInSeconds: number }> {
  const jti = crypto.randomUUID();
  const r = redisClient ?? getRedisClient();
  try {
    await r.set(`analytics:print_token:${jti}`, userId, 'EX', 60);
  } catch {
    // Allow signature validation even if Redis cache write fails transiently
  }

  const jwt = await new jose.SignJWT({
    purpose: 'analytics_print',
    period: params.period ?? '30d',
    ...(params.from ? { from: params.from } : {}),
    ...(params.to ? { to: params.to } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(getPrintSecret());

  return { token: jwt, expiresInSeconds: 60 };
}

/**
 * Verifies a 60s analytics print token JWT (optionally consuming its one-time Redis nonce).
 */
export async function verifyAnalyticsPrintToken(
  token: string,
  opts: { consume?: boolean; redisClient?: Redis } = {}
): Promise<PrintTokenPayload> {
  const { payload } = await jose.jwtVerify(token, getPrintSecret());
  if (payload.purpose !== 'analytics_print' || typeof payload.sub !== 'string' || !payload.jti) {
    throw new Error('Invalid analytics print token claims');
  }

  if (opts.consume) {
    const r = opts.redisClient ?? getRedisClient();
    const key = `analytics:print_token:${payload.jti}`;
    const stored = await r.get(key);
    if (stored && stored !== payload.sub) {
      throw new Error('Print token subject mismatch');
    }
    if (stored) {
      await r.del(key);
    }
  }

  return {
    userId: payload.sub,
    period: typeof payload.period === 'string' ? payload.period : '30d',
    from: typeof payload.from === 'string' ? payload.from : undefined,
    to: typeof payload.to === 'string' ? payload.to : undefined,
    jti: payload.jti,
  };
}

function escapePdfText(input: string): string {
  const ascii = input.replace(/[^\x20-\x7E]/g, ' ');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

interface PdfLine {
  text: string;
  x?: number;
  y: number;
  size?: number;
  bold?: boolean;
  colorRgb?: [number, number, number];
}

function renderPdfPageStream(title: string, subtitle: string, lines: PdfLine[]): string {
  const ops: string[] = [];
  // Indigo header banner
  ops.push('0.29 0.31 0.87 rg');
  ops.push('0 742 612 50 re f');
  ops.push('1 1 1 rg');
  ops.push(`BT /F2 15 Tf 40 765 Td (${escapePdfText(title)}) Tj ET`);
  ops.push(`BT /F1 9 Tf 40 750 Td (${escapePdfText(subtitle)}) Tj ET`);

  for (const line of lines) {
    const [r, g, b] = line.colorRgb ?? [0.12, 0.14, 0.18];
    const font = line.bold ? '/F2' : '/F1';
    const size = line.size ?? 10;
    const x = line.x ?? 40;
    ops.push(`${r} ${g} ${b} rg`);
    ops.push(`BT ${font} ${size} Tf ${x} ${line.y} Td (${escapePdfText(line.text)}) Tj ET`);
  }

  ops.push('0.55 0.58 0.65 rg');
  ops.push(`BT /F1 8 Tf 40 28 Td (Nebron Analytics Report - Generated ${escapePdfText(new Date().toISOString())}) Tj ET`);
  return ops.join('\n');
}

function buildMultiPagePdf(pageStreams: string[]): Buffer {
  const objects: Array<{ id: number; body: string }> = [];
  const totalPages = Math.max(1, pageStreams.length);
  const firstPageId = 5;
  const pageIds: number[] = [];

  for (let i = 0; i < totalPages; i++) {
    pageIds.push(firstPageId + i * 2);
  }

  objects.push({ id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' });
  objects.push({
    id: 2,
    body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${totalPages} >>`,
  });
  objects.push({ id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' });
  objects.push({ id: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>' });

  for (let i = 0; i < totalPages; i++) {
    const pageId = firstPageId + i * 2;
    const contentId = pageId + 1;
    const stream = pageStreams[i];
    const streamBytes = Buffer.byteLength(stream, 'utf8');
    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`,
    });
    objects.push({
      id: contentId,
      body: `<< /Length ${streamBytes} >>\nstream\n${stream}\nendstream`,
    });
  }

  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(parts[0], 'utf8');

  for (const obj of objects) {
    offsets[obj.id] = bytePos;
    const entry = `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    parts.push(entry);
    bytePos += Buffer.byteLength(entry, 'utf8');
  }

  const xrefOffset = bytePos;
  const maxId = objects.length;
  const xrefLines = [`xref\n0 ${maxId + 1}\n`, '0000000000 65535 f \n'];
  for (let id = 1; id <= maxId; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from([...parts, ...xrefLines, trailer].join(''), 'utf8');
}

export interface CreatorPdfReportInput {
  username: string;
  rangeLabel: string;
  overview: OverviewMetricsResponse;
  posts: PostAnalyticsRow[];
  reels: ReelAnalyticsRow[];
  stories: StoryAnalyticsRow[];
}

/**
 * Renders a valid 4-page creator analytics PDF report buffer (Summary, Daily Activity, Insights, Top Content).
 */
export function generateCreatorReportPdfBuffer(input: CreatorPdfReportInput): Buffer {
  const { username, rangeLabel, overview, posts, reels, stories } = input;
  const handle = `@${username || 'creator'}`;

  // Page 1: Executive Summary + Top 5
  const p1Lines: PdfLine[] = [
    { text: `Account: ${handle}`, y: 710, size: 12, bold: true },
    { text: `Reporting Period: ${rangeLabel}`, y: 693, size: 10, colorRgb: [0.35, 0.38, 0.45] },
    { text: 'Key Performance Summary', y: 664, size: 12, bold: true },
    {
      text: `Followers: ${overview.followers.total} total (+${overview.followers.gained} gained)   |   Profile Visits: ${overview.profileVisits}`,
      y: 644,
      size: 10,
    },
    {
      text: `Content Published: ${overview.content.posts} posts, ${overview.content.reels} reels, ${overview.content.stories} stories`,
      y: 626,
      size: 10,
    },
    {
      text: `Impressions: ${overview.engagement.impressions}   |   Reach: ${overview.engagement.reach}   |   Views: ${overview.engagement.views}`,
      y: 608,
      size: 10,
    },
    {
      text: `Likes: ${overview.engagement.likes}   |   Comments: ${overview.engagement.comments}   |   Shares: ${overview.engagement.shares}   |   Saves: ${overview.engagement.saves}`,
      y: 590,
      size: 10,
    },
    { text: 'Top Performing Content (Top 5)', y: 556, size: 12, bold: true },
  ];

  let y = 536;
  if (overview.topContent.length === 0) {
    p1Lines.push({ text: 'No content interactions recorded in this window.', y, size: 10 });
  } else {
    for (const item of overview.topContent.slice(0, 5)) {
      const preview = (item.preview || item.contentType).slice(0, 52);
      p1Lines.push({
        text: `[${item.contentType.toUpperCase()}] ${preview}`,
        y,
        size: 10,
        bold: true,
      });
      p1Lines.push({
        text: `Imps ${item.metrics.impressions} | Views ${item.metrics.views} | Likes ${item.metrics.likes} | Comments ${item.metrics.comments} | Saves ${item.metrics.saves} | Score ${item.metrics.engagementScore}`,
        y: y - 14,
        size: 9,
        colorRgb: [0.35, 0.38, 0.45],
      });
      y -= 36;
    }
  }

  // Page 2: Daily Activity Table (up to 32 recent rows)
  const p2Lines: PdfLine[] = [
    { text: 'Daily Metrics Breakdown (Most Recent Days)', y: 710, size: 12, bold: true },
    {
      text: 'Date         Follows   Imps     Reach    Views    Likes    Comments  Shares   Saves',
      y: 686,
      size: 9,
      bold: true,
    },
  ];
  const recentDays = [...overview.dailyActivity].slice(-30).reverse();
  let dy = 668;
  for (const d of recentDays) {
    if (dy < 60) break;
    const rowText = [
      d.date.padEnd(12, ' '),
      String(d.followersGained).padEnd(9, ' '),
      String(d.impressions).padEnd(8, ' '),
      String(d.reach).padEnd(8, ' '),
      String(d.views).padEnd(8, ' '),
      String(d.likes).padEnd(8, ' '),
      String(d.comments).padEnd(9, ' '),
      String(d.shares).padEnd(8, ' '),
      String(d.saves),
    ].join(' ');
    p2Lines.push({ text: rowText, y: dy, size: 8.5 });
    dy -= 18;
  }

  // Page 3: Timing & Mix Insights
  const totalEng =
    overview.engagement.likes +
    overview.engagement.comments +
    overview.engagement.shares +
    overview.engagement.saves;
  const engRate =
    overview.engagement.impressions > 0
      ? ((totalEng / overview.engagement.impressions) * 100).toFixed(2)
      : '0.00';
  const bestHoursText =
    overview.bestTimeToPost.length > 0
      ? overview.bestTimeToPost.map((h) => `${String(h).padStart(2, '0')}:00 UTC`).join(', ')
      : 'Insufficient data';

  const p3Lines: PdfLine[] = [
    { text: 'Creator Engagement & Posting Timing Insights', y: 710, size: 12, bold: true },
    { text: `Overall Engagement Rate: ${engRate}% (${totalEng} total interactions)`, y: 684, size: 10 },
    {
      text: `Best Performing Day: ${overview.bestPerformingDay ?? 'N/A'}`,
      y: 664,
      size: 10,
    },
    { text: `Top Posting Hours (UTC): ${bestHoursText}`, y: 644, size: 10 },
    { text: 'Content Format Snapshot', y: 608, size: 12, bold: true },
    { text: `Posts Analyzed: ${posts.length}`, y: 586, size: 10 },
    { text: `Reels Analyzed: ${reels.length}`, y: 568, size: 10 },
    { text: `Stories Analyzed: ${stories.length}`, y: 550, size: 10 },
  ];

  // Page 4: Per-Content Performance Table (Top 20)
  const p4Lines: PdfLine[] = [
    { text: 'Per-Content Performance Table (Top 20)', y: 710, size: 12, bold: true },
    { text: 'Type    Preview                                  Reach/Views  Likes  Comments  Rate/Comp', y: 686, size: 9, bold: true },
  ];

  const combinedRows: Array<{ type: string; preview: string; primary: number; likes: number; comments: number; rate: string }> = [
    ...posts.map((p) => ({
      type: 'post',
      preview: p.preview || p.postId,
      primary: p.reach,
      likes: p.likes,
      comments: p.comments,
      rate: `${p.engagementRate}%`,
    })),
    ...reels.map((r) => ({
      type: 'reel',
      preview: r.preview || r.reelId,
      primary: r.views,
      likes: r.likes,
      comments: r.comments,
      rate: `${r.completionRate}%`,
    })),
    ...stories.map((s) => ({
      type: 'story',
      preview: s.preview || s.storyId,
      primary: s.totalViews,
      likes: 0,
      comments: s.replies,
      rate: `${s.completionRate}%`,
    })),
  ].slice(0, 20);

  let cy = 668;
  for (const row of combinedRows) {
    if (cy < 60) break;
    const text = `${row.type.toUpperCase().padEnd(7, ' ')} ${row.preview.slice(0, 38).padEnd(40, ' ')} ${String(row.primary).padEnd(12, ' ')} ${String(row.likes).padEnd(6, ' ')} ${String(row.comments).padEnd(9, ' ')} ${row.rate}`;
    p4Lines.push({ text, y: cy, size: 8.5 });
    cy -= 20;
  }
  if (combinedRows.length === 0) {
    p4Lines.push({ text: 'No content rows matched the selected reporting window.', y: 660, size: 10 });
  }

  return buildMultiPagePdf([
    renderPdfPageStream(`Nebron Creator Analytics — ${handle}`, `Page 1 of 4 • Summary (${rangeLabel})`, p1Lines),
    renderPdfPageStream(`Nebron Creator Analytics — ${handle}`, `Page 2 of 4 • Daily Breakdown`, p2Lines),
    renderPdfPageStream(`Nebron Creator Analytics — ${handle}`, `Page 3 of 4 • Audience & Timing`, p3Lines),
    renderPdfPageStream(`Nebron Creator Analytics — ${handle}`, `Page 4 of 4 • Content Table`, p4Lines),
  ]);
}
