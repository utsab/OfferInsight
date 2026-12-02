import { NextRequest, NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { buildInstructorDeepWorkView } from '@/app/lib/deep-work/instructor-view';
import { prisma } from '@/db';

/** One student's Deep Work for the instructor Users tab: slots, attendance, plans and summaries. */
export async function GET(_request: NextRequest, context: { params: Promise<{ userId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { userId } = await context.params;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const [signups, sessions, absences, overrides] = await Promise.all([
      prisma.deepWorkSlotSignup.findMany({ where: { userId }, select: { slotKey: true } }),
      prisma.deepWorkSession.findMany({
        where: { userId },
        orderBy: { scheduledStart: 'desc' },
        select: {
          id: true,
          slotKey: true,
          scheduledStart: true,
          scheduledEnd: true,
          status: true,
          plan: true,
          summary: true,
          firstCheckOnTrack: true,
          startedAt: true,
          screenShareStartedAt: true,
          nextScreenCheckAt: true,
          podId: true,
          podRemovedAt: true,
          checkInDoneAt: true,
          wrapUpAt: true,
          stoppedSharingEarlyAt: true,
          pod: { select: { sessions: { select: { userId: true, user: { select: { name: true } } } } } },
        },
      }),
      prisma.deepWorkAbsence.findMany({
        where: { userId },
        orderBy: { occurrenceStart: 'desc' },
        select: { id: true, slotKey: true, occurrenceStart: true, emailedAt: true },
      }),
      prisma.deepWorkOverride.findMany({
        where: { userId },
        orderBy: { originalStart: 'desc' },
        select: { id: true, originalSlotKey: true, originalStart: true, newSlotKey: true, newStart: true, createdAt: true },
      }),
    ]);

    return NextResponse.json(
      buildInstructorDeepWorkView({
        slotKeys: signups.map((s) => s.slotKey),
        sessions: sessions.map(({ pod, ...s }) => ({
          ...s,
          partnerNames: (pod?.sessions ?? []).filter((p) => p.userId !== userId).map((p) => p.user.name ?? 'Student'),
        })),
        absences,
        overrides,
      })
    );
  } catch (error) {
    console.error('Error fetching Deep Work for instructor:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
