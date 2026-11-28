/**
 * Absences: a student signed up for a slot, the occurrence ended, and they never joined.
 * The cron runs a few times a day, shortly after sessions end, and logs each absence once.
 */
import { DEEP_WORK_SESSION_MINUTES, DEEP_WORK_TIMEZONE, getDeepWorkSlot, lastEndedSlotStart } from '@/app/lib/deep-work/slots';

/** Only sessions that ended this recently are checked, so a first deploy doesn't email about old weeks. */
export const ABSENCE_LOOKBACK_HOURS = 30;

export type AbsenceCandidate = { userId: string; slotKey: string; start: Date; end: Date };

/**
 * Each signup's most recent ended occurrence, if it ended within the lookback and the
 * signup already existed when it started (picking a slot after it began isn't an absence).
 */
export function recentlyEndedOccurrences(
  signups: { userId: string; slotKey: string; createdAt: Date }[],
  now = new Date(),
  lookbackHours = ABSENCE_LOOKBACK_HOURS
): AbsenceCandidate[] {
  const result: AbsenceCandidate[] = [];
  for (const signup of signups) {
    const slot = getDeepWorkSlot(signup.slotKey);
    if (!slot) continue;
    const start = lastEndedSlotStart(slot, now);
    const end = new Date(start.getTime() + DEEP_WORK_SESSION_MINUTES * 60_000);
    if (end.getTime() > now.getTime()) continue;
    if (now.getTime() - end.getTime() > lookbackHours * 3_600_000) continue;
    if (signup.createdAt.getTime() > start.getTime()) continue;
    result.push({ userId: signup.userId, slotKey: signup.slotKey, start, end });
  }
  return result;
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
