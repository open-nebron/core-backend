export type CsvCell = string | number | null | undefined;

/**
 * Escapes a single CSV value safely for RFC-4180 spreadsheets and mitigates formula injection.
 */
export function escapeCsvCell(value: CsvCell): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Serializes header row + rows into a UTF-8 CSV string with CRLF line endings.
 */
export function toCsvString(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers.map((h) => escapeCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export const CREATOR_CSV_HEADERS = [
  'Date',
  'Content Type',
  'Content ID',
  'Caption',
  'Impressions',
  'Reach',
  'Views',
  'Unique Views',
  'Likes',
  'Comments',
  'Replies',
  'Reactions',
  'Saves',
  'Shares',
  'Profile Visits',
  'New Follows',
  'Engagement Rate',
  'Avg Watch Seconds',
  'Completion Rate',
];

export const ADMIN_PLATFORM_CSV_HEADERS = [
  'Date',
  'Users Total',
  'Users New',
  'Users Active',
  'Posts',
  'Reels',
  'Stories',
  'Messages',
  'Calls',
  'Reports Pending',
  'Reports Resolved',
  'Bans',
];
