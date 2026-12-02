import { randomUUID } from 'crypto';
import { NextRequest, NextResponse, after } from 'next/server';
import { Prisma } from '@prisma/client';
import { studentIdForRequest } from '@/app/lib/deep-work/session-store';
import {
  DEEP_WORK_SESSION_MINUTES,
  joinableDeepWorkSession,
  practiceModeEnabled,
} from '@/app/lib/deep-work/slots';
import { livekitConfig } from '@/app/lib/deep-work/livekit';
import { onSessionJoined } from '@/app/lib/deep-work/notifications';
import { ensurePod } from '@/app/lib/deep-work/pods';
import { loadDeepWorkSchedule } from '@/app/lib/deep-work/schedule-store';
import { actionItemsForHost, notesSyncDue, syncMentoringNotes } from '@/app/lib/deep-work/action-items';
import { clampPracticeMinutes, openingMessage, PRACTICE_SLOT_KEY, roomNameForSession, type OpenerNotes } from '@/app/lib/deep-work/sessions';
import { prisma } from '@/db';

type Occurrence = { slotKey: string; scheduledStart: Date; scheduledEnd: Date };
type JoiningUser = { name: string | null; mentoringNotesUrl: string | null; mentoringNotesSyncedAt: Date | null } | null;

/** The notes part of the opener: the doc link and the action items already worked on. */
async function openerNotes(userId: string, user: JoiningUser): Promise<OpenerNotes | null> {
  if (!user?.mentoringNotesUrl) return null;
  const items = await actionItemsForHost(userId);
  return { url: user.mentoringNotesUrl, attemptedItems: items.filter((i) => i.attempted).map((i) => i.text) };
}

/** Re-read the notes doc after the response when it's stale, so joining never waits on Google or Claude. */
function syncNotesLater(userId: string, user: JoiningUser, now: Date) {
  if (!user || !notesSyncDue(user, now)) return;
  const run = () =>
    syncMentoringNotes(userId).catch((err) => console.error('Mentoring notes sync at join failed:', err));
  try {
    after(run);
  } catch {
    void run(); // outside a request scope (tests, scripts)
  }
}

/** Create the session row (with the host's opening message), or return the existing one. */
async function findOrCreateSession(
  userId: string,
  user: JoiningUser,
  occ: Occurrence,
  practiceTimings: { practiceScreenCheckMinutes: number | null; practiceShareReminderMinutes: number | null } | null = null
) {
  const userName = user?.name ?? null;
  const where = { userId_scheduledStart: { userId, scheduledStart: occ.scheduledStart } };
  const existing = await prisma.deepWorkSession.findUnique({ where });
  if (existing) return existing;
  const notes = await openerNotes(userId, user);
  const id = randomUUID();
  try {
    return await prisma.deepWorkSession.create({
      data: {
        id,
        userId,
        slotKey: occ.slotKey,
        scheduledStart: occ.scheduledStart,
        scheduledEnd: occ.scheduledEnd,
        livekitRoom: roomNameForSession(id),
        ...(practiceTimings ?? {}),
        messages: { create: { role: 'AI', content: openingMessage(userName, occ.scheduledEnd, livekitConfig() !== null, notes) } },
      },
    });
  } catch (error) {
    // A second tab joined at the same moment: use the row it created.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return prisma.deepWorkSession.findUniqueOrThrow({ where });
    }
    throw error;
  }
}

/** Pair the student now if the slot has started (best-effort: the room page retries). */
async function pairNow(sessionId: string) {
  await ensurePod(sessionId).catch((err) => console.error('Deep Work pairing at join failed:', err));
}

/**
 * Join the student's current Deep Work session (from 10 minutes before a slot starts
 * until it ends). Body `{ practice: true }` starts a practice session instead, when
 * DEEP_WORK_PRACTICE_MODE=true or the page was opened with ?practice_mode=true (the card
 * sends `practiceViaUrl: true`). Optional `screenCheckMinutes` / `shareReminderMinutes`
 * (from ?screen_check_minutes / ?share_reminder_minutes) set a new practice session's test timings, and
 * `durationMinutes` (?duration_minutes, 6 to 120) its length. Returns `{ sessionId }`.
 */
export async function POST(request: NextRequest) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });

    const body = await request.json().catch(() => ({}));
    const now = new Date();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, mentoringNotesUrl: true, mentoringNotesSyncedAt: true },
    });

    if (body?.practice === true) {
      if (!practiceModeEnabled() && body?.practiceViaUrl !== true) {
        return NextResponse.json({ error: 'Practice sessions are turned off.' }, { status: 403 });
      }
      const open = await prisma.deepWorkSession.findFirst({
        where: { userId, slotKey: PRACTICE_SLOT_KEY, status: 'ACTIVE', scheduledEnd: { gt: now } },
        orderBy: { scheduledStart: 'desc' },
      });
      const scheduledStart = new Date(Math.floor(now.getTime() / 1000) * 1000);
      const session =
        open ??
        (await findOrCreateSession(userId, user, {
          slotKey: PRACTICE_SLOT_KEY,
          scheduledStart,
          scheduledEnd: new Date(
            scheduledStart.getTime() +
              (clampPracticeMinutes(body?.durationMinutes, 'duration') ?? DEEP_WORK_SESSION_MINUTES) * 60_000
          ),
        }, {
          practiceScreenCheckMinutes: clampPracticeMinutes(body?.screenCheckMinutes, 'screenCheck'),
          practiceShareReminderMinutes: clampPracticeMinutes(body?.shareReminderMinutes, 'shareReminder'),
        }));
      await onSessionJoined(session);
      await pairNow(session.id);
      syncNotesLater(userId, user, now);
      return NextResponse.json({ sessionId: session.id });
    }

    // Standing slots after this week's skips and moves.
    const { slotKeys, overrides } = await loadDeepWorkSchedule(userId, now);
    const joinable = joinableDeepWorkSession(slotKeys, now, overrides);
    if (!joinable) {
      return NextResponse.json(
        { error: 'None of your Deep Work sessions is open right now. Joining opens 10 minutes before the start.' },
        { status: 409 }
      );
    }
    const session = await findOrCreateSession(userId, user, {
      slotKey: joinable.slotKey,
      scheduledStart: new Date(joinable.startIso),
      scheduledEnd: new Date(joinable.endIso),
    });
    // Queues the 5-minute share reminder and the summary nudge (once per session).
    await onSessionJoined(session);
    await pairNow(session.id);
    syncNotesLater(userId, user, now);
    return NextResponse.json({ sessionId: session.id });
  } catch (error) {
    console.error('Error joining Deep Work session:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
