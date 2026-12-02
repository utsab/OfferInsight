/**
 * What an instructor sees about one student's Deep Work in the Users tab: their standing
 * slots, attendance, and each session's plan, summary and 30-minute on-track result, plus
 * one-week skips and moves.
 */
import { DeepWorkSessionStatus } from '@prisma/client';
import { WRAP_UP_LEAD_MINUTES } from '@/app/lib/deep-work/sessions';
import { getDeepWorkSlot, slotLabel, sortSlotKeys } from '@/app/lib/deep-work/slots';

/** Joining more than this many minutes after the scheduled start counts as late. */
export const DEEP_WORK_LATE_GRACE_MINUTES = 10;

/**
 * Wrap-up starts on its own 5 minutes before the end. Ending more than this many minutes
 * before that (clicking End session) counts as ending early.
 */
export const DEEP_WORK_EARLY_END_GRACE_MINUTES = 2;

export type DeepWorkHistoryEntry =
  | {
      kind: 'session';
      id: string;
      slotKey: string;
      scheduledStart: string;
      scheduledEnd: string;
      status: DeepWorkSessionStatus;
      plan: string | null;
      summary: string | null;
      /** Minutes after the scheduled start the student joined, when past the grace period; null if on time */
      lateMinutes: number | null;
      /** Whether the student ever got screen sharing working this session */
      sharedScreen: boolean;
      /** Minutes from joining to first sharing; null if unknown (sessions before this was recorded) or never shared */
      shareDelayMinutes: number | null;
      /** true on track, false drifted, null no 30-minute check happened */
      firstCheckOnTrack: boolean | null;
      /** A dev-only practice session; left out of the stats */
      practice: boolean;
      /** Start of the standing session this week's was moved from; null if not moved */
      movedFromStart: string | null;
      /** The pod they worked in, for its chat log; null if they worked alone */
      podId: string | null;
      /** Partners' names in that pod */
      partnerNames: string[];
      /** An instructor removed them from the pod */
      removedFromPod: boolean;
      /** They ticked step 1, "We checked in" with their partner */
      checkedIn: boolean;
      /** They clicked End session early: when, and how many minutes before the scheduled end; null if not early */
      endedEarlyAt: string | null;
      endedEarlyMinutes: number | null;
      /** They stopped sharing during the first 30 minutes at least once */
      stoppedSharingEarly: boolean;
    }
  | {
      kind: 'absence';
      id: string;
      slotKey: string;
      scheduledStart: string;
      /** Whether the "absence logged" email went out */
      emailed: boolean;
      /** Start of the standing session this week's was moved from; null if not moved */
      movedFromStart: string | null;
      /** The student skipped this week ahead of time (skips count as absences, no email is sent) */
      skipped: boolean;
    }
  | {
      /** The student skipped or moved one week of a standing slot (listed at the original time) */
      kind: 'change';
      id: string;
      slotKey: string;
      scheduledStart: string;
      action: 'skip' | 'move';
      newSlotKey: string | null;
      newStart: string | null;
      /** When the student made the change */
      changedAt: string;
    };

export type InstructorDeepWorkView = {
  /** Standing weekly picks, e.g. ["Monday 7-9 PM", "Saturday 12-2 PM"] */
  slots: string[];
  stats: {
    attended: number;
    absences: number;
    /** Attended sessions joined more than DEEP_WORK_LATE_GRACE_MINUTES after the start */
    late: number;
    /** Attended sessions the student ended early (End session before the automatic wrap-up) */
    endedEarly: number;
    /** Attended sessions where the student turned on screen sharing */
    sharedScreen: number;
    /** Sessions judged on track at the 30-minute check, out of `checked` */
    onTrack: number;
    checked: number;
    /** One-week skips, including upcoming ones (past skips also count in `absences`) */
    skipped: number;
    /** One-week moves to another slot, including upcoming ones */
    moved: number;
  };
  /** Sessions and absences, newest first */
  history: DeepWorkHistoryEntry[];
};

export function buildInstructorDeepWorkView(input: {
  slotKeys: string[];
  sessions: {
    id: string;
    slotKey: string;
    scheduledStart: Date;
    scheduledEnd: Date;
    status: DeepWorkSessionStatus;
    plan: string | null;
    summary: string | null;
    firstCheckOnTrack: boolean | null;
    startedAt: Date;
    screenShareStartedAt: Date | null;
    /** Set when sharing first starts; tells older sessions (before screenShareStartedAt) that sharing happened */
    nextScreenCheckAt: Date | null;
    podId?: string | null;
    partnerNames?: string[];
    podRemovedAt?: Date | null;
    checkInDoneAt?: Date | null;
    /** When the session moved to wrap-up: automatic at end minus 5 minutes, or End session */
    wrapUpAt?: Date | null;
    stoppedSharingEarlyAt?: Date | null;
  }[];
  absences: { id: string; slotKey: string; occurrenceStart: Date; emailedAt: Date | null }[];
  overrides?: {
    id: string;
    originalSlotKey: string;
    originalStart: Date;
    newSlotKey: string | null;
    newStart: Date | null;
    createdAt: Date;
  }[];
}): InstructorDeepWorkView {
  const overrides = input.overrides ?? [];
  const skippedStarts = new Set(overrides.filter((o) => !o.newStart).map((o) => o.originalStart.getTime()));
  const movedFrom = new Map(
    overrides.filter((o) => o.newStart).map((o) => [o.newStart!.getTime(), o.originalStart.toISOString()])
  );
  const shared = (s: (typeof input.sessions)[number]) => s.screenShareStartedAt !== null || s.nextScreenCheckAt !== null;
  const lateMinutes = (s: (typeof input.sessions)[number]) => {
    const minutes = Math.floor((s.startedAt.getTime() - s.scheduledStart.getTime()) / 60_000);
    return minutes > DEEP_WORK_LATE_GRACE_MINUTES ? minutes : null;
  };
  const earlyMinutes = (s: (typeof input.sessions)[number]) => {
    if (!s.wrapUpAt) return null;
    const autoWrapUp = s.scheduledEnd.getTime() - WRAP_UP_LEAD_MINUTES * 60_000;
    if (s.wrapUpAt.getTime() >= autoWrapUp - DEEP_WORK_EARLY_END_GRACE_MINUTES * 60_000) return null;
    return Math.round((s.scheduledEnd.getTime() - s.wrapUpAt.getTime()) / 60_000);
  };
  const sessions: DeepWorkHistoryEntry[] = input.sessions.map((s) => ({
    kind: 'session',
    id: s.id,
    slotKey: s.slotKey,
    scheduledStart: s.scheduledStart.toISOString(),
    scheduledEnd: s.scheduledEnd.toISOString(),
    status: s.status,
    plan: s.plan,
    summary: s.summary,
    firstCheckOnTrack: s.firstCheckOnTrack,
    lateMinutes: lateMinutes(s),
    sharedScreen: shared(s),
    shareDelayMinutes: s.screenShareStartedAt
      ? Math.max(0, Math.round((s.screenShareStartedAt.getTime() - s.startedAt.getTime()) / 60_000))
      : null,
    practice: !getDeepWorkSlot(s.slotKey),
    movedFromStart: movedFrom.get(s.scheduledStart.getTime()) ?? null,
    podId: s.podId ?? null,
    partnerNames: s.partnerNames ?? [],
    removedFromPod: Boolean(s.podRemovedAt),
    checkedIn: Boolean(s.checkInDoneAt),
    endedEarlyAt: earlyMinutes(s) !== null ? s.wrapUpAt!.toISOString() : null,
    endedEarlyMinutes: earlyMinutes(s),
    stoppedSharingEarly: Boolean(s.stoppedSharingEarlyAt),
  }));
  const absences: DeepWorkHistoryEntry[] = input.absences.map((a) => ({
    kind: 'absence',
    id: a.id,
    slotKey: a.slotKey,
    scheduledStart: a.occurrenceStart.toISOString(),
    emailed: a.emailedAt !== null,
    movedFromStart: movedFrom.get(a.occurrenceStart.getTime()) ?? null,
    skipped: skippedStarts.has(a.occurrenceStart.getTime()),
  }));
  // A skip that has been logged as an absence shows once, as "Absent (skipped ahead)".
  const absenceStarts = new Set(input.absences.map((a) => a.occurrenceStart.getTime()));
  const changes: DeepWorkHistoryEntry[] = overrides
    .filter((o) => o.newStart || !absenceStarts.has(o.originalStart.getTime()))
    .map((o) => ({
      kind: 'change',
      id: o.id,
      slotKey: o.originalSlotKey,
      scheduledStart: o.originalStart.toISOString(),
      action: o.newStart ? 'move' : 'skip',
      newSlotKey: o.newSlotKey,
      newStart: o.newStart?.toISOString() ?? null,
      changedAt: o.createdAt.toISOString(),
    }));

  const real = input.sessions.filter((s) => getDeepWorkSlot(s.slotKey));
  const checked = real.filter((s) => s.firstCheckOnTrack !== null);

  return {
    slots: sortSlotKeys(input.slotKeys).map((key) => slotLabel(getDeepWorkSlot(key)!)),
    stats: {
      attended: real.length,
      absences: absences.length,
      late: real.filter((s) => lateMinutes(s) !== null).length,
      endedEarly: real.filter((s) => earlyMinutes(s) !== null).length,
      sharedScreen: real.filter(shared).length,
      onTrack: checked.filter((s) => s.firstCheckOnTrack).length,
      checked: checked.length,
      skipped: overrides.filter((o) => !o.newStart).length,
      moved: overrides.filter((o) => o.newStart).length,
    },
    history: [...sessions, ...absences, ...changes].sort((a, b) => Date.parse(b.scheduledStart) - Date.parse(a.scheduledStart)),
  };
}
