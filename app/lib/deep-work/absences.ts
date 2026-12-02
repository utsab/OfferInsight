/**
 * Absences: a student signed up for a slot, the occurrence ended, and they never joined.
 * The cron runs a few times a day, shortly after sessions end, and logs each absence once.
 */
import {
  DEEP_WORK_SESSION_MINUTES,
  DEEP_WORK_TIMEZONE,
  effectiveOccurrences,
  getDeepWorkSlot,
  type DeepWorkOverrideRow,
} from '@/app/lib/deep-work/slots';

/** Only sessions that ended this recently are checked, so a first deploy doesn't email about old weeks. */
export const ABSENCE_LOOKBACK_HOURS = 30;

export type AbsenceCandidate = {
  userId: string;
  slotKey: string;
  start: Date;
  end: Date;
  /** The student skipped this week ahead of time: still an absence, but no "you missed it" email */
  skipped?: true;
};

/**
 * Each student's sessions that ended within the lookback, after one-week skips and moves:
 * a skipped week is still an absence (Utsab, 2026-11-30) but flagged `skipped`, and a moved
 * one counts at its new time. A standing
 * occurrence only counts if the signup existed when it started (picking a slot after it
 * began isn't an absence); a moved-in one always counts, since the student chose it.
 */
export function recentlyEndedOccurrences(
  signups: { userId: string; slotKey: string; createdAt: Date }[],
  now = new Date(),
  lookbackHours = ABSENCE_LOOKBACK_HOURS,
  overridesByUser: Map<string, DeepWorkOverrideRow[]> = new Map()
): AbsenceCandidate[] {
  const byUser = new Map<string, { slotKey: string; createdAt: Date }[]>();
  for (const s of signups) {
    if (!getDeepWorkSlot(s.slotKey)) continue;
    byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s]);
  }
  const sessionMs = DEEP_WORK_SESSION_MINUTES * 60_000;
  const from = new Date(now.getTime() - lookbackHours * 3_600_000 - sessionMs);
  const result: AbsenceCandidate[] = [];
  for (const [userId, userSignups] of byUser) {
    const created = new Map(userSignups.map((s) => [s.slotKey, s.createdAt]));
    const occurrences = effectiveOccurrences([...created.keys()], overridesByUser.get(userId) ?? [], from, now);
    for (const occ of occurrences) {
      if (occ.end.getTime() > now.getTime()) continue;
      if (now.getTime() - occ.end.getTime() > lookbackHours * 3_600_000) continue;
      if (!occ.movedFrom && created.get(occ.slotKey)!.getTime() > occ.start.getTime()) continue;
      result.push({ userId, slotKey: occ.slotKey, start: occ.start, end: occ.end });
    }
    for (const o of overridesByUser.get(userId) ?? []) {
      if (o.newStart || !created.has(o.originalSlotKey)) continue;
      const end = new Date(o.originalStart.getTime() + sessionMs);
      if (end.getTime() > now.getTime()) continue;
      if (now.getTime() - end.getTime() > lookbackHours * 3_600_000) continue;
      if (created.get(o.originalSlotKey)!.getTime() > o.originalStart.getTime()) continue;
      result.push({ userId, slotKey: o.originalSlotKey, start: o.originalStart, end, skipped: true });
    }
  }
  return result.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** "Monday, November 30 at 7:00 PM PST" */
export function absenceLabel(start: Date): string {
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
