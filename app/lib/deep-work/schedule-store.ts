/** Loading a student's Deep Work schedule: standing picks plus nearby one-week skips and moves. */
import { overrideWhere, upcomingWeekChanges } from '@/app/lib/deep-work/overrides';
import { deepWorkSchedulePayload, type DeepWorkOverrideRow } from '@/app/lib/deep-work/slots';
import { prisma } from '@/db';

const OVERRIDE_SELECT = { originalSlotKey: true, originalStart: true, newSlotKey: true, newStart: true } as const;

export async function loadDeepWorkSchedule(
  userId: string,
  now = new Date()
): Promise<{ slotKeys: string[]; overrides: DeepWorkOverrideRow[] }> {
  const [signups, overrides] = await Promise.all([
    prisma.deepWorkSlotSignup.findMany({ where: { userId }, select: { slotKey: true } }),
    prisma.deepWorkOverride.findMany({ where: { userId, ...overrideWhere(now) }, select: OVERRIDE_SELECT }),
  ]);
  return { slotKeys: signups.map((s) => s.slotKey), overrides };
}

/** Nearby overrides for many students at once (the crons), grouped by student. */
export async function loadOverridesByUser(now = new Date()): Promise<Map<string, DeepWorkOverrideRow[]>> {
  const rows = await prisma.deepWorkOverride.findMany({
    where: overrideWhere(now),
    select: { userId: true, ...OVERRIDE_SELECT },
  });
  const byUser = new Map<string, DeepWorkOverrideRow[]>();
  for (const { userId, ...row } of rows) byUser.set(userId, [...(byUser.get(userId) ?? []), row]);
  return byUser;
}

/** What the schedule routes return. */
export function schedulePayload(slotKeys: string[], overrides: DeepWorkOverrideRow[], now = new Date()) {
  return deepWorkSchedulePayload(slotKeys, now, overrides, upcomingWeekChanges(slotKeys, overrides, now));
}
