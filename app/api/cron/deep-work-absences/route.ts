import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { authorizeCronRequest } from '@/app/lib/cron-auth';
import { absenceLabel, recentlyEndedOccurrences } from '@/app/lib/deep-work/absences';
import { loadOverridesByUser } from '@/app/lib/deep-work/schedule-store';
import { buildDeepWorkAbsenceEmail, sendEmail } from '@/app/lib/email';
import { prisma } from '@/db';

/**
 * Shortly after Deep Work sessions end: log an absence for each signed-up student who never
 * joined, and email them once with a link to reschedule. Runs a few times a day (see
 * vercel.json), and is safe to re-run. `?dryRun=true` only lists who would be logged.
 */
export async function GET(request: NextRequest) {
  try {
    const denied = authorizeCronRequest(request);
    if (denied) return denied;

    const dryRun = new URL(request.url).searchParams.get('dryRun') === 'true';
    const now = new Date();
    const signups = await prisma.deepWorkSlotSignup.findMany({
      select: { userId: true, slotKey: true, createdAt: true },
    });
    // Skipped weeks are logged as absences (without the email); moved weeks count at their new time.
    const candidates = recentlyEndedOccurrences(signups, now, undefined, await loadOverridesByUser(now));

    const results: { userId: string; slotKey: string; start: string; status: string }[] = [];
    for (const occ of candidates) {
      const base = { userId: occ.userId, slotKey: occ.slotKey, start: occ.start.toISOString() };
      const [joined, logged] = await Promise.all([
        prisma.deepWorkSession.findUnique({
          where: { userId_scheduledStart: { userId: occ.userId, scheduledStart: occ.start } },
          select: { id: true },
        }),
        prisma.deepWorkAbsence.findUnique({
          where: { userId_occurrenceStart: { userId: occ.userId, occurrenceStart: occ.start } },
          select: { id: true },
        }),
      ]);
      if (joined) continue;
      if (logged) continue;
      if (dryRun) {
        results.push({ ...base, status: occ.skipped ? 'would log (skipped)' : 'would log' });
        continue;
      }

      let absenceId: string;
      try {
        absenceId = (
          await prisma.deepWorkAbsence.create({
            data: { userId: occ.userId, slotKey: occ.slotKey, occurrenceStart: occ.start },
          })
        ).id;
      } catch (error) {
        // A run that overlapped this one logged it first.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
        throw error;
      }

      if (occ.skipped) {
        // They chose to skip, so no "you missed your session" email.
        results.push({ ...base, status: 'logged (skipped), not emailed' });
        continue;
      }

      const user = await prisma.user.findUnique({ where: { id: occ.userId }, select: { name: true, email: true } });
      if (!user?.email) {
        results.push({ ...base, status: 'logged, no email address' });
        continue;
      }
      try {
        await sendEmail({ to: user.email, ...buildDeepWorkAbsenceEmail({ studentName: user.name, sessionLabel: absenceLabel(occ.start) }) });
        await prisma.deepWorkAbsence.update({ where: { id: absenceId }, data: { emailedAt: new Date() } });
        results.push({ ...base, status: 'logged and emailed' });
      } catch (error) {
        console.error(`Failed to send Deep Work absence email to user ${occ.userId}:`, error instanceof Error ? error.message : error);
        results.push({ ...base, status: 'logged, email failed' });
      }
    }

    return NextResponse.json({ dryRun, checked: candidates.length, results });
  } catch (error) {
    console.error('Error logging Deep Work absences:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
