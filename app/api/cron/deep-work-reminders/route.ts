import { NextRequest, NextResponse } from 'next/server';
import { authorizeCronRequest } from '@/app/lib/cron-auth';
import { syncPreSessionReminders, upcomingReminderOccurrences } from '@/app/lib/deep-work/notifications';
import { loadOverridesByUser } from '@/app/lib/deep-work/schedule-store';
import { slackConfigured } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

/**
 * Daily: queue a Slack DM 30 minutes before each Deep Work session in the next 36 hours,
 * using Slack's own scheduled messages (so no per-minute cron is needed). Safe to re-run:
 * already queued reminders are skipped. `?dryRun=true` only lists what would be queued.
 */
export async function GET(request: NextRequest) {
  try {
    const denied = authorizeCronRequest(request);
    if (denied) return denied;

    const dryRun = new URL(request.url).searchParams.get('dryRun') === 'true';
    const now = new Date();
    const signups = await prisma.deepWorkSlotSignup.findMany({ select: { userId: true, slotKey: true } });
    const byUser = new Map<string, string[]>();
    for (const s of signups) byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s.slotKey]);
    // One-week skips and moves: no reminder for a skipped week, and a moved one is reminded at its new time.
    const overrides = await loadOverridesByUser(now);

    if (dryRun || !slackConfigured()) {
      const upcoming = [...byUser].map(([userId, keys]) => ({
        userId,
        reminders: upcomingReminderOccurrences(keys, now, undefined, overrides.get(userId) ?? []).map((o) => ({ slotKey: o.slotKey, postAt: o.postAt.toISOString() })),
      }));
      return NextResponse.json({ dryRun: true, slackConfigured: slackConfigured(), students: upcoming.length, upcoming });
    }

    for (const [userId, keys] of byUser) {
      await syncPreSessionReminders(userId, keys, now, undefined, overrides.get(userId) ?? []);
    }
    return NextResponse.json({ students: byUser.size });
  } catch (error) {
    console.error('Error queuing Deep Work reminders:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
