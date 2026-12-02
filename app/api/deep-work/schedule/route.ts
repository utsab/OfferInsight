import { NextRequest, NextResponse } from 'next/server';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { syncPreSessionReminders } from '@/app/lib/deep-work/notifications';
import { loadDeepWorkSchedule, schedulePayload } from '@/app/lib/deep-work/schedule-store';
import { validateSlotSelection } from '@/app/lib/deep-work/slots';
import { prisma } from '@/db';

/** The student's weekly Deep Work slots and next session. Instructors may pass `?userId=`. */
export async function GET(request: NextRequest) {
  try {
    const { userId, error } = await getUserIdForRequest(request);
    if (!userId) {
      return NextResponse.json({ error: error || 'Unauthorized' }, { status: 401 });
    }
    const { slotKeys, overrides } = await loadDeepWorkSchedule(userId);
    return NextResponse.json(schedulePayload(slotKeys, overrides));
  } catch (error) {
    console.error('Error fetching Deep Work schedule:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}

/** Replace the signed-in student's picks. Body: `{ slotKeys: ["mon-19", "thu-18"] }`. */
export async function PUT(request: NextRequest) {
  try {
    if (new URL(request.url).searchParams.has('userId')) {
      return NextResponse.json(
        { error: 'Students choose their own Deep Work sessions.' },
        { status: 403 }
      );
    }
    const { userId, error } = await getUserIdForRequest(request);
    if (!userId) {
      return NextResponse.json({ error: error || 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const slotKeys = body?.slotKeys;
    const invalid = validateSlotSelection(slotKeys);
    if (invalid) {
      return NextResponse.json({ error: invalid }, { status: 400 });
    }

    const now = new Date();
    await prisma.$transaction([
      prisma.deepWorkSlotSignup.deleteMany({ where: { userId } }),
      prisma.deepWorkSlotSignup.createMany({
        data: (slotKeys as string[]).map((slotKey) => ({ userId, slotKey })),
      }),
      // Upcoming one-week skips/moves of dropped slots, or moves onto a slot that's now a
      // standing pick, no longer make sense.
      prisma.deepWorkOverride.deleteMany({
        where: {
          userId,
          originalStart: { gt: now },
          OR: [{ originalSlotKey: { notIn: slotKeys as string[] } }, { newSlotKey: { in: slotKeys as string[] } }],
        },
      }),
    ]);

    // Cancel Slack reminders for dropped slots and queue ones for the new picks.
    await syncPreSessionReminders(userId, slotKeys as string[]);

    const { overrides } = await loadDeepWorkSchedule(userId, now);
    return NextResponse.json(schedulePayload(slotKeys as string[], overrides, now));
  } catch (error) {
    console.error('Error saving Deep Work schedule:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
