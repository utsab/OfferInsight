/**
 * Deep Work session rooms: the shapes the API returns, and the rules for which phase a
 * session is in. Kept free of Prisma and network calls so it can be unit tested.
 */
import { DEEP_WORK_TIMEZONE, getDeepWorkSlot, slotLabel } from '@/app/lib/deep-work/slots';

export const PRACTICE_SLOT_KEY = 'practice';
export const MAX_STUDENT_MESSAGE_CHARS = 4000;

export type DeepWorkSessionStatus = 'ACTIVE' | 'WRAPPING_UP' | 'COMPLETED';
export type DeepWorkMessageRole = 'AI' | 'STUDENT';

/**
 * What the AI host is doing right now.
 * - planning: waiting for the student's plan for this session
 * - working: plan captured, student is heads-down; the host answers briefly
 * - summary: student ended (or time ran out); waiting for a progress summary
 * - done: summary captured, session closed
 */
export type DeepWorkPhase = 'planning' | 'working' | 'summary' | 'done';

export function sessionPhase(session: {
  status: DeepWorkSessionStatus;
  plan: string | null;
}): DeepWorkPhase {
  if (session.status === 'COMPLETED') return 'done';
  if (session.status === 'WRAPPING_UP') return 'summary';
  return session.plan ? 'working' : 'planning';
}

/** Chime if a student who must share still hasn't, this long after their plan was saved (step 3 opened). */
export const SHARE_REMINDER_MINUTES = 5;

/** Step 1: the first minutes of the session are for checking in with the partner. */
export const CHECK_IN_MINUTES = 10;
/** Step 4: the wrap-up (summary) starts this long before the scheduled end. */
export const WRAP_UP_LEAD_MINUTES = 5;

/** When the room switches to the summary on its own. */
export function wrapUpStartsAt(scheduledEnd: string | Date): number {
  return new Date(scheduledEnd).getTime() - WRAP_UP_LEAD_MINUTES * 60_000;
}

export type StepState = 'locked' | 'current' | 'done';

/**
 * The room's four steps, in order: check in with your partner, plan with the host, share
 * your screen, summary. Steps 1-3 unlock one after another; step 4 opens with the wrap-up
 * (5 minutes before the end, or End clicked). Each student moves on their own.
 */
export function sessionSteps(
  session: Pick<
    DeepWorkSessionView,
    'status' | 'plan' | 'checkInDoneAt' | 'checkInSkipped' | 'screenShareStartedAt' | 'nextScreenCheckAt'
  >
): { checkIn: StepState; plan: StepState; share: StepState; summary: StepState } {
  const wrapping = session.status !== 'ACTIVE';
  const checkedIn = Boolean(session.checkInDoneAt) || session.checkInSkipped;
  const planned = Boolean(session.plan);
  const shared = Boolean(session.screenShareStartedAt || session.nextScreenCheckAt);
  return {
    checkIn: checkedIn ? 'done' : wrapping ? 'locked' : 'current',
    plan: planned ? 'done' : checkedIn && !wrapping ? 'current' : 'locked',
    share: shared ? 'done' : planned && !wrapping ? 'current' : 'locked',
    summary: session.status === 'COMPLETED' ? 'done' : wrapping ? 'current' : 'locked',
  };
}

/** Practice sessions remind after 1 minute, in production too, so the flow is quick to test. */
export const PRACTICE_SHARE_REMINDER_MINUTES = 1;

/** Bounds for the practice timings a URL can set (?screen_check_minutes, ?share_reminder_minutes, ?duration_minutes). */
export const PRACTICE_TIMING_LIMITS = {
  screenCheck: { min: 1, max: 60 },
  shareReminder: { min: 0.5, max: 30 },
  /** ?duration_minutes: the practice session's total length; wrap-up (step 4) is 5 minutes before its end */
  duration: { min: 6, max: 120 },
} as const;

/** The session fields the screen check and share reminder timings depend on. */
export type TimingSource = {
  slotKey: string;
  practiceScreenCheckMinutes?: number | null;
  practiceShareReminderMinutes?: number | null;
};

/** A URL-supplied practice timing, clamped to its bounds; null when missing or not a number. */
export function clampPracticeMinutes(value: unknown, kind: keyof typeof PRACTICE_TIMING_LIMITS): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  const { min, max } = PRACTICE_TIMING_LIMITS[kind];
  return Math.min(max, Math.max(min, n));
}

/**
 * Minutes after the plan before the share reminder. Practice sessions use the minutes saved
 * from the URL, else PRACTICE_SHARE_REMINDER_MINUTES. DEEP_WORK_SHARE_REMINDER_MINUTES
 * shortens real sessions for local testing (ignored in production).
 */
export function shareReminderMinutes(source?: TimingSource | null, env: NodeJS.ProcessEnv = process.env): number {
  if (source?.slotKey === PRACTICE_SLOT_KEY) return source.practiceShareReminderMinutes ?? PRACTICE_SHARE_REMINDER_MINUTES;
  const override = Number(env.DEEP_WORK_SHARE_REMINDER_MINUTES);
  return env.NODE_ENV !== 'production' && Number.isFinite(override) && override > 0 ? override : SHARE_REMINDER_MINUTES;
}

/** Minutes after they stop sharing during the first 30 minutes before the beeps and Slack nudge. */
export const SHARE_STOPPED_REMINDER_MINUTES = 2;

/**
 * Milliseconds until the "share your screen" chime, or null when it doesn't apply.
 * - Stopped sharing during the first 30 minutes: 2 minutes after they stopped.
 * - Never shared: counted from when the plan was saved (step 3 opened).
 * Null when sharing isn't required, they're sharing now, or there's no plan yet.
 */
export function shareReminderDelayMs(
  session: Pick<
    DeepWorkSessionView,
    'status' | 'shareRequired' | 'nextScreenCheckAt' | 'screenShareStartedAt' | 'planSavedAt' | 'screenShareStoppedAt'
  >,
  sharingNow: boolean,
  now = Date.now(),
  reminderMs = SHARE_REMINDER_MINUTES * 60_000
): number | null {
  if (session.status !== 'ACTIVE' || !session.shareRequired || sharingNow) return null;
  if (session.screenShareStoppedAt) {
    return Math.max(0, Date.parse(session.screenShareStoppedAt) + SHARE_STOPPED_REMINDER_MINUTES * 60_000 - now);
  }
  if (session.nextScreenCheckAt || session.screenShareStartedAt || !session.planSavedAt) return null;
  return Math.max(0, Date.parse(session.planSavedAt) + reminderMs - now);
}

export function roomNameForSession(sessionId: string): string {
  return `dw-${sessionId}`;
}

/** "Monday 7-9 PM", or "Practice session" for a dev-only session. */
export function sessionSlotLabel(slotKey: string): string {
  if (slotKey === PRACTICE_SLOT_KEY) return 'Practice session';
  const slot = getDeepWorkSlot(slotKey);
  return slot ? slotLabel(slot) : 'Deep Work session';
}

/** "7:00 PM" in Pacific time. */
export function pacificClockTime(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DEEP_WORK_TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function firstName(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/**
 * Screen sharing is required for the first 30 minutes: while a session is running and its
 * first screen check (the 30-minute mark) hasn't happened yet. After that check, on track
 * or not, sharing is the student's choice. Without LiveKit set up it's never required.
 */
export function screenShareRequired(params: {
  status: DeepWorkSessionStatus;
  livekitConfigured: boolean;
  firstCheckDone: boolean;
}): boolean {
  return params.livekitConfigured && params.status === 'ACTIVE' && !params.firstCheckDone;
}

/** The student's monthly notes, for the opener: the doc link and the action items already worked on. */
export type OpenerNotes = { url: string; attemptedItems: string[] };

/** The host's first message, written when the session row is created. */
export function openingMessage(
  name: string | null | undefined,
  scheduledEnd: Date,
  withPartner = false,
  notes: OpenerNotes | null = null
): string {
  const hello = firstName(name) ? `Hi ${firstName(name)}!` : 'Hi!';
  const share = withPartner
    ? 'Once you have checked in with your partner (step 1), tell me your plan here. After that you will share your screen. '
    : '';
  const ask =
    'What do you plan to get done in this session? The more specific, the better, ' +
    'for example "send 5 applications" or "finish the README section of my open source PR".';
  const welcome = `${hello} Welcome to Deep Work. You have until ${pacificClockTime(scheduledEnd)} PT. ` + share;
  if (!notes) return welcome + ask;

  const done = notes.attemptedItems.length
    ? 'From your latest mentoring notes, you have already worked on:\n' +
      notes.attemptedItems.map((item) => `✓ ${item}`).join('\n') +
      '\nNice work! 🎉\n\n'
    : '';
  return (
    welcome.trimEnd() +
    '\n\n' +
    done +
    `Before you plan, reread your monthly meeting notes to decide what to work on next: ${notes.url}\n\n` +
    ask
  );
}

/** The host's message when the student clicks End or time runs out. */
export function wrapUpMessage(plan: string | null): string {
  const planPart = plan ? ` Your plan was: "${plan.trim().replace(/[.!\s]+$/, '')}".` : '';
  return (
    `Time to wrap up.${planPart} How did it go? Tell me what you got done, ` +
    'what is left, and anything that got in the way.'
  );
}

export function validateStudentMessage(content: unknown): string | null {
  if (typeof content !== 'string' || content.trim().length === 0) {
    return 'Type a message first.';
  }
  if (content.length > MAX_STUDENT_MESSAGE_CHARS) {
    return `Messages can be up to ${MAX_STUDENT_MESSAGE_CHARS} characters.`;
  }
  return null;
}

export type DeepWorkMessageView = {
  id: string;
  role: DeepWorkMessageRole;
  content: string;
  createdAt: string;
};

export type DeepWorkSessionView = {
  id: string;
  slotKey: string;
  label: string;
  scheduledStart: string;
  scheduledEnd: string;
  /** When the student first joined (the row was created) */
  startedAt: string;
  status: DeepWorkSessionStatus;
  phase: DeepWorkPhase;
  plan: string | null;
  summary: string | null;
  wrapUpAt: string | null;
  endedAt: string | null;
  screenShareOn: boolean;
  nextScreenCheckAt: string | null;
  /** The last screen check asked "keep sharing or turn it off?" */
  pendingShareChoice: boolean;
  /** The 30-minute check's result: true on track, false drifted, null not checked yet */
  firstCheckOnTrack: boolean | null;
  /** Sharing is still expected: the share reminder applies (see screenShareRequired) */
  shareRequired: boolean;
  /** When sharing first started this session */
  screenShareStartedAt: string | null;
  /** Step 1 ticked */
  checkInDoneAt: string | null;
  /** Step 1 doesn't apply: no partners without LiveKit, or an instructor removed them from their pod */
  checkInSkipped: boolean;
  /** When the plan was first saved (step 2 done) */
  planSavedAt: string | null;
  /** They stopped sharing during the first 30 minutes and haven't reshared */
  screenShareStoppedAt: string | null;
};

/** What GET /api/deep-work/sessions/[id] and the session actions return. */
export type DeepWorkSessionPayload = {
  session: DeepWorkSessionView;
  messages: DeepWorkMessageView[];
  /** False when LIVEKIT_* env vars are missing: chat works, screen share is off */
  livekitConfigured: boolean;
  /** How often the browser keeps a frame and sends a screen check */
  screenCheck: { checkIntervalMs: number; frameIntervalMs: number };
  /** How long after the plan is saved the "you haven't shared yet" reminder fires */
  shareReminderMs: number;
};

type SessionRow = {
  id: string;
  slotKey: string;
  scheduledStart: Date;
  scheduledEnd: Date;
  startedAt?: Date;
  status: DeepWorkSessionStatus;
  plan: string | null;
  summary: string | null;
  wrapUpAt: Date | null;
  endedAt: Date | null;
  screenShareOn?: boolean;
  nextScreenCheckAt?: Date | null;
  pendingShareChoice?: boolean;
  firstCheckOnTrack?: boolean | null;
  screenShareStartedAt?: Date | null;
  checkInDoneAt?: Date | null;
  planSavedAt?: Date | null;
  screenShareStoppedAt?: Date | null;
};

type ViewExtras = { shareRequired?: boolean; checkInSkipped?: boolean };

type MessageRow = { id: string; role: DeepWorkMessageRole; content: string; createdAt: Date };

export function toSessionView(row: SessionRow, extras: ViewExtras = {}): DeepWorkSessionView {
  return {
    id: row.id,
    slotKey: row.slotKey,
    label: sessionSlotLabel(row.slotKey),
    scheduledStart: row.scheduledStart.toISOString(),
    scheduledEnd: row.scheduledEnd.toISOString(),
    startedAt: (row.startedAt ?? row.scheduledStart).toISOString(),
    status: row.status,
    phase: sessionPhase(row),
    plan: row.plan,
    summary: row.summary,
    wrapUpAt: row.wrapUpAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    screenShareOn: row.screenShareOn ?? false,
    nextScreenCheckAt: row.nextScreenCheckAt?.toISOString() ?? null,
    pendingShareChoice: row.pendingShareChoice ?? false,
    firstCheckOnTrack: row.firstCheckOnTrack ?? null,
    shareRequired: extras.shareRequired ?? false,
    screenShareStartedAt: row.screenShareStartedAt?.toISOString() ?? null,
    checkInDoneAt: row.checkInDoneAt?.toISOString() ?? null,
    checkInSkipped: extras.checkInSkipped ?? false,
    planSavedAt: row.planSavedAt?.toISOString() ?? null,
    screenShareStoppedAt: row.screenShareStoppedAt?.toISOString() ?? null,
  };
}

export function toMessageView(row: MessageRow): DeepWorkMessageView {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
  };
}
