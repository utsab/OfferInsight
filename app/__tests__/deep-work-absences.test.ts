jest.mock('@/db', () => ({
  prisma: {
    deepWorkOverride: { findMany: jest.fn(() => Promise.resolve([])) },
    deepWorkSlotSignup: { findMany: jest.fn() },
    deepWorkSession: { findUnique: jest.fn() },
    deepWorkAbsence: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    user: { findUnique: jest.fn() },
  },
}));
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: jest.fn() })) }));
jest.mock('@/app/lib/email', () => ({ ...jest.requireActual('@/app/lib/email'), sendEmail: jest.fn() }));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/cron/deep-work-absences/route';
import { absenceLabel, recentlyEndedOccurrences } from '@/app/lib/deep-work/absences';
import { buildDeepWorkAbsenceEmail, sendEmail } from '@/app/lib/email';
import { lastEndedSlotStart, getDeepWorkSlot } from '@/app/lib/deep-work/slots';
import { prisma } from '@/db';

const db = prisma as unknown as {
  deepWorkSlotSignup: { findMany: jest.Mock };
  deepWorkSession: { findUnique: jest.Mock };
  deepWorkAbsence: Record<'findUnique' | 'create' | 'update', jest.Mock>;
  user: { findUnique: jest.Mock };
  deepWorkOverride: { findMany: jest.Mock };
};

// Tuesday 2026-12-01, 05:10 UTC = Monday Nov 30, 9:10 PM PST (10 minutes after the Monday 7-9 PM slot)
const NOW = new Date('2026-12-01T05:10:00Z');
const MON_START = new Date('2026-12-01T03:00:00Z');
const signup = (overrides: Record<string, unknown> = {}) => ({
  userId: 'user-1',
  slotKey: 'mon-19',
  createdAt: new Date('2026-11-20T00:00:00Z'),
  ...overrides,
});

describe('lastEndedSlotStart', () => {
  it('finds the occurrence that just ended', () => {
    expect(lastEndedSlotStart(getDeepWorkSlot('mon-19')!, NOW).toISOString()).toBe(MON_START.toISOString());
  });

  it("returns last week's while this week's is still running", () => {
    expect(lastEndedSlotStart(getDeepWorkSlot('mon-19')!, new Date('2026-12-01T04:00:00Z')).toISOString()).toBe(
      '2026-11-24T03:00:00.000Z'
    );
  });
});

describe('recentlyEndedOccurrences', () => {
  it('picks slots that ended within the lookback', () => {
    const result = recentlyEndedOccurrences([signup(), signup({ slotKey: 'thu-18' })], NOW);
    expect(result).toEqual([{ userId: 'user-1', slotKey: 'mon-19', start: MON_START, end: new Date('2026-12-01T05:00:00Z') }]);
  });

  it('ignores a slot picked after the session started', () => {
    expect(recentlyEndedOccurrences([signup({ createdAt: new Date('2026-12-01T03:30:00Z') })], NOW)).toEqual([]);
  });
});

describe('the absence email', () => {
  it('says an absence was logged and links to rescheduling', () => {
    process.env.NEXTAUTH_URL = 'https://osr.example.com';
    const mail = buildDeepWorkAbsenceEmail({ studentName: 'Sam', sessionLabel: absenceLabel(MON_START) });
    expect(mail.subject).toBe('Absence logged for your Deep Work session on Monday, November 30');
    expect(mail.text).toContain('an absence was logged');
    expect(mail.text).toContain('https://osr.example.com/account#deep-work');
    expect(mail.html).toContain('Reschedule Deep Work');
  });
});

describe('GET /api/cron/deep-work-absences', () => {
  const req = (q = '') =>
    new NextRequest(`http://localhost/api/cron/deep-work-absences${q}`, { headers: { authorization: 'Bearer secret' } });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    process.env.CRON_SECRET = 'secret';
    db.deepWorkSlotSignup.findMany.mockResolvedValue([signup()]);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkAbsence.findUnique.mockResolvedValue(null);
    db.deepWorkAbsence.create.mockResolvedValue({ id: 'a1' });
    db.user.findUnique.mockResolvedValue({ name: 'Sam', email: 'sam@example.com' });
  });
  afterEach(() => jest.useRealTimers());

  it('logs the absence and emails the student once', async () => {
    const body = await (await GET(req())).json();
    expect(db.deepWorkAbsence.create).toHaveBeenCalledWith({ data: { userId: 'user-1', slotKey: 'mon-19', occurrenceStart: MON_START } });
    expect((sendEmail as jest.Mock).mock.calls[0][0].to).toBe('sam@example.com');
    expect(db.deepWorkAbsence.update.mock.calls[0][0].data.emailedAt).toBeInstanceOf(Date);
    expect(body.results[0].status).toBe('logged and emailed');
  });

  it('skips students who joined, even late', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue({ id: 's1' });
    await GET(req());
    expect(db.deepWorkAbsence.create).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does not log or email twice', async () => {
    db.deepWorkAbsence.findUnique.mockResolvedValue({ id: 'a1' });
    await GET(req());
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('only lists in a dry run', async () => {
    const body = await (await GET(req('?dryRun=true'))).json();
    expect(body.results[0].status).toBe('would log');
    expect(db.deepWorkAbsence.create).not.toHaveBeenCalled();
  });

  it('requires the cron secret', async () => {
    const res = await GET(new NextRequest('http://localhost/api/cron/deep-work-absences'));
    expect(res.status).toBe(401);
  });
});

describe('absences with one-week changes', () => {
  const TUE_START = new Date('2026-12-01T22:00:00Z');
  const afterTue = new Date('2026-12-02T00:10:00Z');

  it('still counts a skipped week, flagged as skipped', () => {
    const skips = new Map([['user-1', [{ originalSlotKey: 'mon-19', originalStart: MON_START, newSlotKey: null, newStart: null }]]]);
    expect(recentlyEndedOccurrences([signup()], NOW, undefined, skips)).toEqual([
      { userId: 'user-1', slotKey: 'mon-19', start: MON_START, end: new Date('2026-12-01T05:00:00Z'), skipped: true },
    ]);
  });

  it('counts a moved week at its new time, and not at the old one', () => {
    const moves = new Map([
      ['user-1', [{ originalSlotKey: 'mon-19', originalStart: MON_START, newSlotKey: 'tue-14', newStart: TUE_START }]],
    ]);
    expect(recentlyEndedOccurrences([signup()], NOW, undefined, moves)).toEqual([]);
    expect(recentlyEndedOccurrences([signup()], afterTue, undefined, moves)).toEqual([
      { userId: 'user-1', slotKey: 'tue-14', start: TUE_START, end: new Date('2026-12-02T00:00:00Z') },
    ]);
  });

  it('the cron logs a skipped week as an absence without emailing', async () => {
    jest.useFakeTimers({ now: NOW });
    process.env.CRON_SECRET = 'secret';
    db.deepWorkSlotSignup.findMany.mockResolvedValue([signup()]);
    db.deepWorkOverride.findMany.mockResolvedValueOnce([
      { userId: 'user-1', originalSlotKey: 'mon-19', originalStart: MON_START, newSlotKey: null, newStart: null },
    ]);
    const body = await (
      await GET(new NextRequest('http://localhost/api/cron/deep-work-absences', { headers: { authorization: 'Bearer secret' } }))
    ).json();
    expect(body.results).toEqual([expect.objectContaining({ status: 'logged (skipped), not emailed' })]);
    expect(db.deepWorkAbsence.create).toHaveBeenCalledWith({ data: { userId: 'user-1', slotKey: 'mon-19', occurrenceStart: MON_START } });
    expect(sendEmail).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
});
