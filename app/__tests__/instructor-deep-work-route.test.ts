jest.mock('@/db', () => ({
  prisma: {
    deepWorkOverride: { findMany: jest.fn(() => Promise.resolve([])) },
    user: { findUnique: jest.fn() },
    deepWorkSlotSignup: { findMany: jest.fn() },
    deepWorkSession: { findMany: jest.fn() },
    deepWorkAbsence: { findMany: jest.fn() },
  },
}));
jest.mock('@/app/lib/instructor-auth', () => ({ getInstructorSession: jest.fn() }));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/instructor/students/[userId]/deep-work/route';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock };
  deepWorkSlotSignup: { findMany: jest.Mock };
  deepWorkSession: { findMany: jest.Mock };
  deepWorkAbsence: { findMany: jest.Mock };
};
const mockSession = getInstructorSession as jest.Mock;
const get = (userId = 'user-1') =>
  GET(new NextRequest(`http://localhost/api/instructor/students/${userId}/deep-work`), {
    params: Promise.resolve({ userId }),
  });

const session = (overrides: Record<string, unknown>) => ({
  id: 's',
  slotKey: 'mon-19',
  scheduledStart: new Date('2026-11-24T03:00:00Z'),
  scheduledEnd: new Date('2026-11-24T05:00:00Z'),
  status: 'COMPLETED',
  plan: 'Fix the flaky test',
  summary: 'Fixed it',
  firstCheckOnTrack: true,
  startedAt: new Date('2026-11-24T03:02:00Z'),
  screenShareStartedAt: new Date('2026-11-24T03:05:00Z'),
  nextScreenCheckAt: new Date('2026-11-24T03:35:00Z'),
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockResolvedValue({ id: 'i1', role: 'READ_ONLY' });
  db.user.findUnique.mockResolvedValue({ id: 'user-1' });
  db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'sat-12' }, { slotKey: 'mon-19' }]);
  db.deepWorkSession.findMany.mockResolvedValue([
    session({ id: 's2', slotKey: 'sat-12', scheduledStart: new Date('2026-11-28T20:00:00Z'), scheduledEnd: new Date('2026-11-28T22:00:00Z'), firstCheckOnTrack: false, screenShareStartedAt: null, nextScreenCheckAt: null, startedAt: new Date('2026-11-28T20:25:00Z'), wrapUpAt: new Date('2026-11-28T21:12:00Z'), stoppedSharingEarlyAt: new Date('2026-11-28T20:40:00Z') }),
    session({ id: 's1', wrapUpAt: new Date('2026-11-24T04:55:30Z') }),
    session({ id: 'p1', slotKey: 'practice', scheduledStart: new Date('2026-11-20T20:00:00Z'), firstCheckOnTrack: null, screenShareStartedAt: null }),
  ]);
  db.deepWorkAbsence.findMany.mockResolvedValue([
    { id: 'a1', slotKey: 'mon-19', occurrenceStart: new Date('2026-12-01T03:00:00Z'), emailedAt: new Date() },
  ]);
});

describe('GET /api/instructor/students/[userId]/deep-work', () => {
  it('returns slots, stats and a newest-first history of sessions and absences', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.slots).toEqual(['Monday 7-9 PM', 'Saturday 12-2 PM']);
    expect(body.stats).toEqual({ attended: 2, late: 1, endedEarly: 1, absences: 1, sharedScreen: 1, onTrack: 1, checked: 2, skipped: 0, moved: 0 });
    expect(body.history.map((h: { kind: string; id: string }) => `${h.kind}:${h.id}`)).toEqual([
      'absence:a1',
      'session:s2',
      'session:s1',
      'session:p1',
    ]);
    expect(body.history[2]).toMatchObject({ plan: 'Fix the flaky test', summary: 'Fixed it', firstCheckOnTrack: true });
    expect(body.history[1]).toMatchObject({ sharedScreen: false, shareDelayMinutes: null, lateMinutes: 25 });
    // Clicked End session at 1:12 PM in a 12-2 PM session: 48 minutes early
    expect(body.history[1]).toMatchObject({ endedEarlyAt: '2026-11-28T21:12:00.000Z', endedEarlyMinutes: 48, stoppedSharingEarly: true });
    expect(body.history[2].stoppedSharingEarly).toBe(false);
    // The automatic wrap-up at end minus 5 minutes is not early
    expect(body.history[2]).toMatchObject({ endedEarlyAt: null, endedEarlyMinutes: null });
    // Joined 2 minutes in: within the 10-minute grace period
    expect(body.history[2].lateMinutes).toBeNull();
    expect(body.history[2]).toMatchObject({ sharedScreen: true, shareDelayMinutes: 3 });
    // Older sessions with no screenShareStartedAt still count as shared if a screen check was scheduled
    expect(body.history[3]).toMatchObject({ sharedScreen: true, shareDelayMinutes: null });
    expect(body.history[3].practice).toBe(true);
    expect(body.history[0].emailed).toBe(true);
  });

  it('requires an instructor', async () => {
    mockSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it('404s for an unknown student', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await get('nope')).status).toBe(404);
  });
});
