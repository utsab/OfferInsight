/**
 * Deep Work sessions: 2-hour AI-hosted focus sessions. Students pick 2 of these
 * fixed weekly slots (Pacific time); picks repeat every week until changed.
 * Editing this list is all it takes to add, move or drop a slot.
 */
import { DAY_LABELS } from '@/app/lib/calendar/constants';
import { getZonedParts, zonedWallTimeToUtc } from '@/app/lib/calendar/slots';
import type { WeekChange } from '@/app/lib/deep-work/overrides';

export const DEEP_WORK_TIMEZONE = 'America/Los_Angeles';
export const DEEP_WORK_SESSION_MINUTES = 120;
export const DEEP_WORK_SLOTS_PER_WEEK = 2;
/** Students may join this many minutes before a session starts. */
export const DEEP_WORK_JOIN_EARLY_MINUTES = 10;

export type DeepWorkSlot = {
  /** Stable id stored in the database, e.g. "mon-19" */
  key: string;
  /** 0 = Sunday … 6 = Saturday */
  dayOfWeek: number;
  /** Local start time HH:mm (24h) in DEEP_WORK_TIMEZONE */
  startTime: string;
};

export const DEEP_WORK_SLOTS: readonly DeepWorkSlot[] = [
  { key: 'mon-19', dayOfWeek: 1, startTime: '19:00' },
  { key: 'tue-14', dayOfWeek: 2, startTime: '14:00' },
  { key: 'wed-14', dayOfWeek: 3, startTime: '14:00' },
  { key: 'thu-18', dayOfWeek: 4, startTime: '18:00' },
  { key: 'sat-12', dayOfWeek: 6, startTime: '12:00' },
  { key: 'sun-12', dayOfWeek: 0, startTime: '12:00' },
];

const MINUTE_MS = 60 * 1000;
const SESSION_MS = DEEP_WORK_SESSION_MINUTES * MINUTE_MS;
const JOIN_EARLY_MS = DEEP_WORK_JOIN_EARLY_MINUTES * MINUTE_MS;

/** True from the join window opening until the session's scheduled end. */
export function canJoinNow(
  session: Pick<NextDeepWorkSession, 'joinOpensIso' | 'endIso'>,
  now = new Date()
): boolean {
  const t = now.getTime();
  return t >= Date.parse(session.joinOpensIso) && t < Date.parse(session.endIso);
}

/** The session the student can join right now, or null outside every join window. */
export function joinableDeepWorkSession(
  slotKeys: readonly string[],
  now = new Date(),
  overrides: readonly DeepWorkOverrideRow[] = []
): NextDeepWorkSession | null {
  const next = nextDeepWorkSession(slotKeys, now, overrides);
  return next && canJoinNow(next, now) ? next : null;
}

export function getDeepWorkSlot(key: string): DeepWorkSlot | undefined {
  return DEEP_WORK_SLOTS.find((slot) => slot.key === key);
}

/** Keys in the fixed slot order (Mon, Tue, … Sun), unknown keys dropped. */
export function sortSlotKeys(keys: readonly string[]): string[] {
  return DEEP_WORK_SLOTS.filter((slot) => keys.includes(slot.key)).map((slot) => slot.key);
}

/** Error message for an invalid pick, or null when it's exactly 2 distinct known slots. */
export function validateSlotSelection(keys: unknown): string | null {
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string')) {
    return 'slotKeys must be a list of slot ids.';
  }
  if (new Set(keys).size !== keys.length) {
    return 'Pick two different sessions.';
  }
  if (keys.some((k) => !getDeepWorkSlot(k))) {
    return 'That session time is not available.';
  }
  if (keys.length !== DEEP_WORK_SLOTS_PER_WEEK) {
    return `Pick exactly ${DEEP_WORK_SLOTS_PER_WEEK} sessions per week.`;
  }
  return null;
}

/** "19:00" → "7", "12:30" → "12:30" */
function hourLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? String(hour12) : `${hour12}:${String(m).padStart(2, '0')}`;
}

function endTime(startTime: string): string {
  const [h, m] = startTime.split(':').map(Number);
  const total = (h * 60 + m + DEEP_WORK_SESSION_MINUTES) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** "7-9 PM", "11 AM-1 PM" */
export function slotTimeRange(slot: DeepWorkSlot): string {
  const end = endTime(slot.startTime);
  const startPm = Number(slot.startTime.split(':')[0]) >= 12;
  const endPm = Number(end.split(':')[0]) >= 12;
  const suffix = (pm: boolean) => (pm ? 'PM' : 'AM');
  return startPm === endPm
    ? `${hourLabel(slot.startTime)}-${hourLabel(end)} ${suffix(endPm)}`
    : `${hourLabel(slot.startTime)} ${suffix(startPm)}-${hourLabel(end)} ${suffix(endPm)}`;
}

/** "Monday 7-9 PM" */
export function slotLabel(slot: DeepWorkSlot): string {
  return `${DAY_LABELS[slot.dayOfWeek]} ${slotTimeRange(slot)}`;
}

/** Start of the slot's current-or-next occurrence: the first one that hasn't ended yet. */
export function nextSlotStart(slot: DeepWorkSlot, now = new Date()): Date {
  const today = getZonedParts(now, DEEP_WORK_TIMEZONE);
  const [hours, minutes] = slot.startTime.split(':').map(Number);
  for (let offset = 0; offset <= 7; offset++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    if (date.getUTCDay() !== slot.dayOfWeek) continue;
    const start = zonedWallTimeToUtc(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      hours,
      minutes,
      DEEP_WORK_TIMEZONE
    );
    if (start.getTime() + SESSION_MS > now.getTime()) return start;
  }
  // Unreachable: some day in the next 8 has the slot's weekday and hasn't ended.
  throw new Error(`No upcoming occurrence for slot ${slot.key}`);
}

/**
 * Start of the slot's most recent occurrence that has already ended, e.g. last Monday's
 * 7 PM session once it's past 9 PM. Exactly one occurrence ends in any 7-day window.
 */
export function lastEndedSlotStart(slot: DeepWorkSlot, now = new Date()): Date {
  return nextSlotStart(slot, new Date(now.getTime() - 7 * 24 * 60 * MINUTE_MS));
}

/** A DeepWorkOverride row; newSlotKey/newStart are null for a skip. */
export type DeepWorkOverrideRow = {
  originalSlotKey: string;
  originalStart: Date;
  newSlotKey: string | null;
  newStart: Date | null;
};

export type Occurrence = {
  slotKey: string;
  start: Date;
  end: Date;
  /** Set when this week's session was moved here from another slot */
  movedFrom: { slotKey: string; start: Date } | null;
};

/** Every occurrence of the slot starting in [from, to). */
export function slotOccurrences(slot: DeepWorkSlot, from: Date, to: Date): Date[] {
  const starts: Date[] = [];
  // nextSlotStart returns the first occurrence that hasn't ended; shift so it's the first starting at or after `from`.
  let start = nextSlotStart(slot, new Date(from.getTime() + SESSION_MS - 1));
  while (start.getTime() < to.getTime()) {
    starts.push(start);
    start = nextSlotStart(slot, new Date(start.getTime() + SESSION_MS + 1));
  }
  return starts;
}

/** Standing occurrences for the picked slots, starting in [from, to). */
export function standingOccurrences(slotKeys: readonly string[], from: Date, to: Date): { slotKey: string; start: Date }[] {
  const result: { slotKey: string; start: Date }[] = [];
  for (const key of slotKeys) {
    const slot = getDeepWorkSlot(key);
    if (!slot) continue;
    for (const start of slotOccurrences(slot, from, to)) result.push({ slotKey: key, start });
  }
  return result.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/**
 * The sessions the student is actually expected at, starting in [from, to): standing ones
 * minus skipped and moved-away weeks, plus moved-in ones.
 */
export function effectiveOccurrences(
  slotKeys: readonly string[],
  overrides: readonly DeepWorkOverrideRow[],
  from: Date,
  to: Date
): Occurrence[] {
  const overridden = new Set(overrides.map((o) => o.originalStart.getTime()));
  const result: Occurrence[] = [];
  const seen = new Set<number>();
  const add = (occ: Occurrence) => {
    if (seen.has(occ.start.getTime())) return;
    seen.add(occ.start.getTime());
    result.push(occ);
  };
  for (const occ of standingOccurrences(slotKeys, from, to)) {
    if (overridden.has(occ.start.getTime())) continue;
    add({ ...occ, end: new Date(occ.start.getTime() + SESSION_MS), movedFrom: null });
  }
  for (const o of overrides) {
    if (!o.newSlotKey || !o.newStart) continue;
    if (!slotKeys.includes(o.originalSlotKey)) continue; // standing pick was dropped since
    if (o.newStart.getTime() < from.getTime() || o.newStart.getTime() >= to.getTime()) continue;
    add({
      slotKey: o.newSlotKey,
      start: o.newStart,
      end: new Date(o.newStart.getTime() + SESSION_MS),
      movedFrom: { slotKey: o.originalSlotKey, start: o.originalStart },
    });
  }
  return result.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export type NextDeepWorkSession = {
  slotKey: string;
  startIso: string;
  endIso: string;
  /** When the Join button turns on (DEEP_WORK_JOIN_EARLY_MINUTES before start) */
  joinOpensIso: string;
  /** True while the session is running now */
  inProgress: boolean;
  /** e.g. "Monday, November 30 at 7:00 PM PST" */
  label: string;
  /** Set when this week's session was moved here from another of the student's slots */
  movedFromSlotKey: string | null;
};

/**
 * The earliest current-or-upcoming session among the student's slots, after this week's
 * skips and moves.
 */
export function nextDeepWorkSession(
  slotKeys: readonly string[],
  now = new Date(),
  overrides: readonly DeepWorkOverrideRow[] = []
): NextDeepWorkSession | null {
  // Moves stay within a week, so two weeks ahead always reaches the next session.
  const next = effectiveOccurrences(
    slotKeys,
    overrides,
    new Date(now.getTime() - SESSION_MS),
    new Date(now.getTime() + 15 * 24 * 60 * MINUTE_MS)
  ).find((occ) => occ.end.getTime() > now.getTime());
  if (!next) return null;
  return {
    slotKey: next.slotKey,
    startIso: next.start.toISOString(),
    endIso: next.end.toISOString(),
    joinOpensIso: new Date(next.start.getTime() - JOIN_EARLY_MS).toISOString(),
    inProgress: next.start.getTime() <= now.getTime(),
    label: new Intl.DateTimeFormat('en-US', {
      timeZone: DEEP_WORK_TIMEZONE,
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(next.start),
    movedFromSlotKey: next.movedFrom?.slotKey ?? null,
  };
}

/** What GET/PUT /api/deep-work/schedule return. */
export type DeepWorkSchedule = {
  slotKeys: string[];
  timezone: string;
  nextSession: NextDeepWorkSession | null;
  /** A "Start practice session" button is offered (see practiceModeEnabled) */
  practiceMode: boolean;
  /** This week's and next week's sessions with their skip/move state (see overrides.ts) */
  weekChanges: WeekChange[];
};

/**
 * Testing aid: with DEEP_WORK_PRACTICE_MODE=true, students can start a session at any time
 * instead of waiting for one of their slots. Works in production too (Utsab, December 2026),
 * so every student sees the button while it is on.
 */
export function practiceModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DEEP_WORK_PRACTICE_MODE === 'true';
}

export function deepWorkSchedulePayload(
  slotKeys: readonly string[],
  now = new Date(),
  overrides: readonly DeepWorkOverrideRow[] = [],
  weekChanges: WeekChange[] = []
): DeepWorkSchedule {
  const sorted = sortSlotKeys(slotKeys);
  return {
    slotKeys: sorted,
    timezone: DEEP_WORK_TIMEZONE,
    nextSession: nextDeepWorkSession(sorted, now, overrides),
    practiceMode: practiceModeEnabled(),
    weekChanges,
  };
}
