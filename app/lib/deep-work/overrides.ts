/**
 * One-week changes to a student's standing Deep Work slots: skip one occurrence, or move it
 * to another slot in the same Monday-to-Sunday week (Pacific time). The standing picks stay
 * as they are. Everything that reads the schedule (joining, Slack reminders, the absence
 * cron, the instructor view) goes through effectiveOccurrences so a skip or move counts.
 */
import { getZonedParts } from '@/app/lib/calendar/slots';
import {
  DEEP_WORK_SLOTS,
  DEEP_WORK_TIMEZONE,
  effectiveOccurrences,
  getDeepWorkSlot,
  slotLabel,
  slotOccurrences,
  standingOccurrences,
  type DeepWorkOverrideRow,
} from '@/app/lib/deep-work/slots';

export type { DeepWorkOverrideRow, Occurrence } from '@/app/lib/deep-work/slots';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How far ahead students can skip or move a session (this week and next). */
export const OVERRIDE_HORIZON_DAYS = 14;

/** "2026-11-30": the Monday (Pacific) of the week a moment falls in. */
export function weekKey(date: Date): string {
  const p = getZonedParts(date, DEEP_WORK_TIMEZONE);
  const local = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const sinceMonday = (local.getUTCDay() + 6) % 7;
  return new Date(local.getTime() - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

/** Overrides worth loading for a query around `now`: anything whose original or new time is near. */
export function overrideWindow(now = new Date()) {
  return {
    from: new Date(now.getTime() - (OVERRIDE_HORIZON_DAYS + 7) * DAY_MS),
    to: new Date(now.getTime() + (OVERRIDE_HORIZON_DAYS + 7) * DAY_MS),
  };
}

/** Prisma `where` for the overrides overrideWindow covers. */
export function overrideWhere(now = new Date()) {
  const { from, to } = overrideWindow(now);
  return {
    OR: [{ originalStart: { gte: from, lt: to } }, { newStart: { gte: from, lt: to } }],
  };
}

/** "Wednesday, December 2 at 2:00 PM PST" */
export function occurrenceLabel(start: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DEEP_WORK_TIMEZONE,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(start);
}

/** "Wed, Dec 2, 2-4 PM" */
export function shortOccurrenceLabel(slotKey: string, start: Date): string {
  const slot = getDeepWorkSlot(slotKey);
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: DEEP_WORK_TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(start);
  return slot ? `${date}, ${slotLabel(slot).split(' ').slice(1).join(' ')}` : date;
}

/**
 * Slots this week's session can move to: the same Monday-to-Sunday week as the original,
 * not started yet, and not already one of the student's sessions that week.
 */
export function moveTargets(
  slotKeys: readonly string[],
  overrides: readonly DeepWorkOverrideRow[],
  originalStart: Date,
  now = new Date()
): { slotKey: string; start: Date }[] {
  const week = weekKey(originalStart);
  const from = new Date(originalStart.getTime() - 8 * DAY_MS);
  const to = new Date(originalStart.getTime() + 8 * DAY_MS);
  const others = overrides.filter((o) => o.originalStart.getTime() !== originalStart.getTime());
  const taken = new Set(
    effectiveOccurrences(slotKeys, others, from, to)
      .filter((occ) => occ.start.getTime() !== originalStart.getTime() || occ.movedFrom)
      .map((occ) => occ.start.getTime())
  );
  const targets: { slotKey: string; start: Date }[] = [];
  for (const slot of DEEP_WORK_SLOTS) {
    for (const start of slotOccurrences(slot, from, to)) {
      if (weekKey(start) !== week) continue;
      if (start.getTime() <= now.getTime()) continue;
      if (start.getTime() === originalStart.getTime()) continue;
      if (taken.has(start.getTime())) continue;
      targets.push({ slotKey: slot.key, start });
    }
  }
  return targets.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export type WeekChange = {
  slotKey: string;
  originalStartIso: string;
  /** "Mon, Dec 7, 7-9 PM" */
  label: string;
  status: 'scheduled' | 'skipped' | 'moved';
  newSlotKey: string | null;
  newStartIso: string | null;
  newLabel: string | null;
  /** False once the original (or moved) session has started */
  canChange: boolean;
  moveOptions: { slotKey: string; startIso: string; label: string }[];
};

/**
 * The student's standing sessions for this week and next, each with its skip/move state,
 * for the account page. Includes a past original that was moved to a time still ahead.
 */
export function upcomingWeekChanges(
  slotKeys: readonly string[],
  overrides: readonly DeepWorkOverrideRow[],
  now = new Date()
): WeekChange[] {
  const from = new Date(now.getTime() - 7 * DAY_MS);
  const to = new Date(now.getTime() + OVERRIDE_HORIZON_DAYS * DAY_MS);
  const byStart = new Map(overrides.map((o) => [o.originalStart.getTime(), o]));
  const thisWeek = weekKey(now);
  const result: WeekChange[] = [];
  for (const occ of standingOccurrences(slotKeys, from, to)) {
    const override = byStart.get(occ.start.getTime());
    const upcoming = occ.start.getTime() > now.getTime();
    const movedAhead = override?.newStart && override.newStart.getTime() > now.getTime();
    if (!upcoming && !(movedAhead && weekKey(occ.start) === thisWeek)) continue;
    const movedStarted = override?.newStart ? override.newStart.getTime() <= now.getTime() : false;
    const canChange = upcoming && !movedStarted;
    result.push({
      slotKey: occ.slotKey,
      originalStartIso: occ.start.toISOString(),
      label: shortOccurrenceLabel(occ.slotKey, occ.start),
      status: !override ? 'scheduled' : override.newStart ? 'moved' : 'skipped',
      newSlotKey: override?.newSlotKey ?? null,
      newStartIso: override?.newStart?.toISOString() ?? null,
      newLabel: override?.newSlotKey && override.newStart ? shortOccurrenceLabel(override.newSlotKey, override.newStart) : null,
      canChange,
      moveOptions: canChange
        ? moveTargets(slotKeys, overrides, occ.start, now).map((t) => ({
            slotKey: t.slotKey,
            startIso: t.start.toISOString(),
            label: shortOccurrenceLabel(t.slotKey, t.start),
          }))
        : [],
    });
  }
  return result;
}

/**
 * Check a skip/move request. Returns an error message, or null when it's allowed.
 * `newStart` null means skip.
 */
export function validateOverrideRequest(
  slotKeys: readonly string[],
  overrides: readonly DeepWorkOverrideRow[],
  originalStart: Date,
  move: { slotKey: string; start: Date } | null,
  now = new Date()
): string | null {
  if (Number.isNaN(originalStart.getTime())) return 'Pick a session to change.';
  if (originalStart.getTime() <= now.getTime()) return 'That session has already started.';
  if (originalStart.getTime() > now.getTime() + OVERRIDE_HORIZON_DAYS * DAY_MS) {
    return `You can only change sessions in the next ${OVERRIDE_HORIZON_DAYS} days.`;
  }
  const standing = standingOccurrences(
    slotKeys,
    new Date(originalStart.getTime() - MINUTE_MS),
    new Date(originalStart.getTime() + MINUTE_MS)
  ).find((occ) => occ.start.getTime() === originalStart.getTime());
  if (!standing) return "That isn't one of your weekly sessions.";
  const existing = overrides.find((o) => o.originalStart.getTime() === originalStart.getTime());
  if (existing?.newStart && existing.newStart.getTime() <= now.getTime()) {
    return 'The moved session has already started.';
  }
  if (move) {
    if (Number.isNaN(move.start.getTime()) || !getDeepWorkSlot(move.slotKey)) return 'That session time is not available.';
    const ok = moveTargets(slotKeys, overrides, originalStart, now).some(
      (t) => t.slotKey === move.slotKey && t.start.getTime() === move.start.getTime()
    );
    if (!ok) return "You can only move to an open session in the same week (Monday to Sunday) that hasn't started yet.";
  }
  return null;
}
