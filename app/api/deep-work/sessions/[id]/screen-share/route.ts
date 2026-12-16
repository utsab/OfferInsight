import { NextRequest, NextResponse } from 'next/server';
import { findOwnSession, isShareRequired, sessionPayload, studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { onScreenShareStarted, onScreenShareStoppedEarly } from '@/app/lib/deep-work/notifications';
import { screenCheckTiming } from '@/app/lib/deep-work/screen-checks';
import { prisma } from '@/db';

type Action = 'started' | 'stopped' | 'keep' | 'turn_off';
const ACTIONS: readonly Action[] = ['started', 'stopped', 'keep', 'turn_off'];

/** `Date.now()` (or ISO string) from the browser for ordering started vs late stop beacons. */
function clientActionAt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Screen-share state from the room page. Body `{ action, at? }`:
 * - `started` / `stopped`: the browser began or stopped publishing its screen
 * - `keep` / `turn_off`: the student's answer to "keep tracking or turn sharing off?"
 * - `at`: optional client timestamp so a delayed leave `stopped` cannot undo a newer `started`
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const { id } = await context.params;
    const session = await findOwnSession(id, userId);
    if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 });

    const body = await request.json().catch(() => null);
    const action = body?.action as Action;
    if (!ACTIONS.includes(action)) {
      return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
    }
    if ((action === 'started' || action === 'keep') && session.status !== 'ACTIVE') {
      return NextResponse.json({ error: 'Screen checks only run during the session.' }, { status: 409 });
    }

    const timing = screenCheckTiming(session);
    const now = new Date();
    // Browser Date.now() for this share instance; leave beacons carry the leave-time value so a
    // late stopped after rejoin+started can be ignored (same clock as the matching started).
    const clientAt = clientActionAt(body?.at);

    if (action === 'started') {
      // Keep a check that's already scheduled, so a refresh can't skip it. If it's overdue
      // (sharing was off for a while), give the browser one frame interval to collect frames.
      const next = session.nextScreenCheckAt;
      const nextScreenCheckAt =
        next === null
          ? new Date(now.getTime() + timing.checkIntervalMs)
          : next.getTime() < now.getTime()
            ? new Date(now.getTime() + timing.frameIntervalMs)
            : next;
      await prisma.deepWorkSession.update({
        where: { id },
        data: {
          screenShareOn: true,
          nextScreenCheckAt,
          screenShareStoppedAt: null,
          screenShareLastStartedAt: clientAt !== null ? new Date(clientAt) : now,
          ...(session.screenShareStartedAt ? {} : { screenShareStartedAt: now }),
        },
      });
      await onScreenShareStarted(id);
    } else if (action === 'stopped') {
      // Stale leave beacon / duplicate stop after a newer started: do not clear share or re-arm nudges.
      if (
        clientAt !== null &&
        session.screenShareLastStartedAt &&
        clientAt < session.screenShareLastStartedAt.getTime()
      ) {
        return NextResponse.json(await sessionPayload(id));
      }
      if (!session.screenShareOn) {
        return NextResponse.json(await sessionPayload(id));
      }
      // Stopping during the first 30 minutes counts like not sharing: beeps and a Slack nudge
      // in 2 minutes, and a "Stopped sharing early" badge for instructors.
      const early = await isShareRequired(session);
      await prisma.deepWorkSession.update({
        where: { id },
        data: {
          screenShareOn: false,
          ...(early ? { screenShareStoppedAt: now, ...(session.stoppedSharingEarlyAt ? {} : { stoppedSharingEarlyAt: now }) } : {}),
        },
      });
      if (early) await onScreenShareStoppedEarly(session, now);
    } else if (session.pendingShareChoice) {
      const minutes = Math.round(timing.checkIntervalMs / 60_000);
      const keep = action === 'keep';
      await prisma.$transaction([
        prisma.deepWorkSession.update({
          where: { id },
          data: keep ? { pendingShareChoice: false } : { pendingShareChoice: false, screenShareOn: false },
        }),
        prisma.deepWorkMessage.create({
          data: { sessionId: id, role: 'STUDENT', content: keep ? 'Keep sharing my screen.' : 'Turn screen sharing off.' },
        }),
        prisma.deepWorkMessage.create({
          data: {
            sessionId: id,
            role: 'AI',
            content: keep
              ? `Got it. Screen sharing stays on, and I'll check again in ${minutes} minutes.`
              : 'Done, screen sharing is off. Keep going with your plan, and share again anytime.',
          },
        }),
      ]);
    }
    return NextResponse.json(await sessionPayload(id));
  } catch (error) {
    console.error('Error updating Deep Work screen share:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
