import { NextRequest, NextResponse } from 'next/server';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { syncPreSessionReminders } from '@/app/lib/deep-work/notifications';
import { validateOverrideRequest } from '@/app/lib/deep-work/overrides';
import { loadDeepWorkSchedule, schedulePayload } from '@/app/lib/deep-work/schedule-store';
import { standingOccurrences } from '@/app/lib/deep-work/slots';
import { prisma } from '@/db';

async function studentId(request: NextRequest): Promise<{ userId: string | null; response?: NextResponse }> {
  if (new URL(request.url).searchParams.has('userId')) {
    return { userId: null, response: NextResponse.json({ error: 'Students change their own Deep Work sessions.' }, { status: 403 }) };
  }
  const { userId, error } = await getUserIdForRequest(request);
  if (!userId) return { userId: null, response: NextResponse.json({ error: error || 'Unauthorized' }, { status: 401 }) };
  return { userId };
}

/** Joining opens 10 minutes early, so a session row can exist before the start. */
async function alreadyJoined(userId: string, starts: Date[]): Promise<boolean> {
  const row = await prisma.deepWorkSession.findFirst({
    where: { userId, scheduledStart: { in: starts } },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Skip or move one week of a standing Deep Work slot.
 * Body: `{ originalStart: ISO, action: "skip" }` or
 * `{ originalStart: ISO, action: "move", newSlotKey: "wed-14", newStart: ISO }`.
 * Replaces any earlier skip/move of that week. Returns the updated schedule.
 */
export async function POST(request: NextRequest) {
  try {
    const { userId, response } = await studentId(request);
    if (!userId) return response!;

    const body = await request.json().catch(() => null);
    const originalStart = new Date(typeof body?.originalStart === 'string' ? body.originalStart : NaN);
    const action = body?.action;
    if (action !== 'skip' && action !== 'move') {
      return NextResponse.json({ error: 'action must be "skip" or "move".' }, { status: 400 });
    }
    const move =
      action === 'move'
        ? {
            slotKey: typeof body?.newSlotKey === 'string' ? body.newSlotKey : '',
            start: new Date(typeof body?.newStart === 'string' ? body.newStart : NaN),
          }
        : null;

    const now = new Date();
    const { slotKeys, overrides } = await loadDeepWorkSchedule(userId, now);
    const invalid = validateOverrideRequest(slotKeys, overrides, originalStart, move, now);
    if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });

    const existing = overrides.find((o) => o.originalStart.getTime() === originalStart.getTime());
    const touched = [originalStart, ...(existing?.newStart ? [existing.newStart] : [])];
    if (await alreadyJoined(userId, touched)) {
      return NextResponse.json({ error: "You've already joined that session." }, { status: 409 });
    }

    // The standing slot that starts then (validateOverrideRequest made sure there is one).
    const originalSlotKey = standingOccurrences(slotKeys, originalStart, new Date(originalStart.getTime() + 1))[0].slotKey;
    const data = { originalSlotKey, newSlotKey: move?.slotKey ?? null, newStart: move?.start ?? null };
    await prisma.deepWorkOverride.upsert({
      where: { userId_originalStart: { userId, originalStart } },
      create: { userId, originalStart, ...data },
      update: data,
    });

    // Cancel the Slack reminder/no-show nudge for the old time and queue them for the new one.
    await syncPreSessionReminders(userId, slotKeys, now);

    const updated = await loadDeepWorkSchedule(userId, now);
    return NextResponse.json(schedulePayload(updated.slotKeys, updated.overrides, now));
  } catch (error) {
    console.error('Error changing a Deep Work week:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}

/** Undo a skip or move: that week goes back to the standing slot. Body: `{ originalStart: ISO }`. */
export async function DELETE(request: NextRequest) {
  try {
    const { userId, response } = await studentId(request);
    if (!userId) return response!;

    const body = await request.json().catch(() => null);
    const originalStart = new Date(typeof body?.originalStart === 'string' ? body.originalStart : NaN);
    const now = new Date();
    const { slotKeys, overrides } = await loadDeepWorkSchedule(userId, now);
    const existing = overrides.find((o) => o.originalStart.getTime() === originalStart.getTime());
    if (!existing) {
      return NextResponse.json({ error: "That week hasn't been skipped or moved." }, { status: 404 });
    }
    if (originalStart.getTime() <= now.getTime()) {
      return NextResponse.json({ error: 'That session has already started.' }, { status: 400 });
    }
    if (existing.newStart && existing.newStart.getTime() <= now.getTime()) {
      return NextResponse.json({ error: 'The moved session has already started.' }, { status: 400 });
    }
    if (existing.newStart && (await alreadyJoined(userId, [existing.newStart]))) {
      return NextResponse.json({ error: "You've already joined the moved session." }, { status: 409 });
    }

    await prisma.deepWorkOverride.delete({ where: { userId_originalStart: { userId, originalStart } } });
    await syncPreSessionReminders(userId, slotKeys, now);

    const updated = await loadDeepWorkSchedule(userId, now);
    return NextResponse.json(schedulePayload(updated.slotKeys, updated.overrides, now));
  } catch (error) {
    console.error('Error undoing a Deep Work week change:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
