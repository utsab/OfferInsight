/**
 * Reading a student's monthly 1:1 notes from a Google Doc. The instructor keeps one doc per
 * student, newest entry first, each entry starting with a date line ("Nov 17" or "Nov 5, 2026").
 * The doc must be shared "anyone with the link can view": we download it as plain text from
 * Google's export link, so no Google sign-in is needed. Only the two newest entries are used;
 * older entries never leave this module.
 */
import { createHash } from 'crypto';

/** How many of the newest notes entries the AI host works from. */
export const NOTES_ENTRIES_USED = 2;
/** At join, re-read the doc when the last read is older than this. */
export const NOTES_STALE_HOURS = 6;
/** Session plans and summaries older than this don't count toward marking items attempted. */
export const ATTEMPT_LOOKBACK_DAYS = 60;
/** Cap on one entry's text sent to Claude, so a huge entry can't blow up the prompt. */
const MAX_ENTRY_CHARS = 12_000;

export type NotesEntry = {
  /** The entry's date (noon UTC on that day) */
  date: Date;
  /** The date line as written, e.g. "Nov 5, 2026" */
  heading: string;
  body: string;
};

export class NotesFetchError extends Error {}

/** What the instructor dashboard shows about one student's notes. */
export type MentoringNotesView = {
  url: string | null;
  syncedAt: string | null;
  error: string | null;
  /** Current action items from the two newest notes entries, in notes order */
  items: {
    id: string;
    text: string;
    sourceMeetingDate: string;
    attemptedAt: string | null;
    attemptedNote: string | null;
  }[];
};

/** The doc id from a Google Docs URL, or null when the URL isn't a Google Doc. */
export function parseGoogleDocId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.google.com') return null;
  const match = parsed.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})(?:\/|$)/);
  return match ? match[1] : null;
}

export function notesExportUrl(docId: string): string {
  return `https://docs.google.com/document/d/${docId}/export?format=txt`;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * A notes entry heading: a line holding only a date, like "Nov 17", "Nov 5, 2026", "June 4, 2026",
 * "November 17th" or "11/17/2026". A date with no year is the latest such date not after `now`
 * (plus a day of slack for time zones). Returns noon UTC on that day, or null.
 */
export function parseEntryDate(line: string, now: Date = new Date()): Date | null {
  const text = line.replace(/[*_#]/g, '').trim();
  let month: number;
  let day: number;
  let year: number | null = null;

  const named = text.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\s*:?$/);
  const numeric = text.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\s*:?$/);
  if (named) {
    const key = named[1].toLowerCase();
    const monthIndex = MONTHS[key] ?? MONTHS[key.slice(0, 3)];
    if (monthIndex === undefined) return null;
    // "Mayday 3" is not a date: the word must be a month name or its abbreviation.
    const fullNames = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    if (key.length > 4 && !fullNames[monthIndex].startsWith(key)) return null;
    month = monthIndex;
    day = Number(named[2]);
    year = named[3] ? Number(named[3]) : null;
  } else if (numeric) {
    month = Number(numeric[1]) - 1;
    day = Number(numeric[2]);
    if (numeric[3]) year = numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3]);
  } else {
    return null;
  }
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;

  const build = (y: number) => {
    const d = new Date(Date.UTC(y, month, day, 12));
    return d.getUTCMonth() === month ? d : null;
  };
  if (year !== null) return build(year);
  const limit = now.getTime() + 24 * 60 * 60 * 1000;
  for (const y of [now.getUTCFullYear(), now.getUTCFullYear() - 1]) {
    const d = build(y);
    if (d && d.getTime() <= limit) return d;
  }
  return null;
}

/** Splits notes text into dated entries, newest first. Text before the first date line is ignored. */
export function splitNotesEntries(text: string, now: Date = new Date()): NotesEntry[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const entries: NotesEntry[] = [];
  let current: { date: Date; heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    const date = line.trim().length <= 40 ? parseEntryDate(line, now) : null;
    if (date) {
      if (current) entries.push({ date: current.date, heading: current.heading, body: tidy(current.lines) });
      current = { date, heading: line.replace(/[*_#]/g, '').trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) entries.push({ date: current.date, heading: current.heading, body: tidy(current.lines) });
  // Stable sort: entries with the same date keep doc order (newest written first).
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.date.getTime() - a.entry.date.getTime() || a.index - b.index)
    .map(({ entry }) => entry);
}

function tidy(lines: string[]): string {
  return lines
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_ENTRY_CHARS);
}

/** The entries the AI works from: the NOTES_ENTRIES_USED newest ones that have any text. */
export function newestEntries(text: string, now: Date = new Date()): NotesEntry[] {
  return splitNotesEntries(text, now)
    .filter((e) => e.body.length > 0)
    .slice(0, NOTES_ENTRIES_USED);
}

/** Changes whenever the text of the used entries changes; unchanged notes skip the Claude call. */
export function entriesHash(entries: NotesEntry[]): string {
  const hash = createHash('sha256');
  for (const e of entries) hash.update(`${e.date.toISOString()}\n${e.body}\n\u0000`);
  return hash.digest('hex');
}

/** Downloads the doc as plain text. Throws NotesFetchError with a message for the instructor. */
export async function fetchNotesText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const docId = parseGoogleDocId(url);
  if (!docId) throw new NotesFetchError('That is not a Google Docs link.');
  let response: Response;
  try {
    response = await fetchImpl(notesExportUrl(docId), { redirect: 'follow', cache: 'no-store' });
  } catch {
    throw new NotesFetchError("Couldn't reach Google Docs. Try Refresh in a minute.");
  }
  const type = response.headers.get('content-type') ?? '';
  // A doc that isn't link-viewable redirects to a Google sign-in page (HTML) or returns 401/403/404.
  if (!response.ok || !type.startsWith('text/plain')) {
    throw new NotesFetchError(
      'Google wouldn\'t share this doc. In the doc, click Share and set General access to "Anyone with the link" (Viewer).'
    );
  }
  return response.text();
}
