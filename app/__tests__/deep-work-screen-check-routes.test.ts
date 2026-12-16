jest.mock('@/db', () => ({
  prisma: {
    deepWorkSession: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    deepWorkMessage: { create: jest.fn() },
    deepWorkScreenCheck: { create: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/deep-work/ai-host', () => ({ anthropicConfigured: jest.fn(() => true), DEEP_WORK_AI_MODEL: 'm', anthropicClient: jest.fn() }));
jest.mock('@/app/lib/deep-work/screen-checks', () => ({
  ...jest.requireActual('@/app/lib/deep-work/screen-checks'),
  runScreenCheck: jest.fn(),
}));

jest.mock('@/app/lib/deep-work/notifications', () => ({
  onDriftedAtFirstCheck: jest.fn(),
  onScreenShareStarted: jest.fn(),
  onScreenShareStoppedEarly: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { onDriftedAtFirstCheck, onScreenShareStarted, onScreenShareStoppedEarly } from '@/app/lib/deep-work/notifications';
import { POST as screenCheck } from '@/app/api/deep-work/sessions/[id]/screen-check/route';
import { POST as screenShare } from '@/app/api/deep-work/sessions/[id]/screen-share/route';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { runScreenCheck } from '@/app/lib/deep-work/screen-checks';
import { prisma } from '@/db';

const db = prisma as unknown as {
  deepWorkSession: Record<'findUnique' | 'findUniqueOrThrow' | 'update' | 'updateMany', jest.Mock>;
  deepWorkMessage: { create: jest.Mock };
  deepWorkScreenCheck: { create: jest.Mock };
};
const mockCheck = runScreenCheck as jest.Mock;
const NOW = new Date('2026-11-27T03:30:00Z');
const params = { params: Promise.resolve({ id: 's1' }) };
const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost/api/deep-work/sessions/s1/${path}`, { method: 'POST', body: JSON.stringify(body) });
const goodBody = { image: 'data:image/jpeg;base64,QUJD', frameTimes: ['2026-11-27T03:05:00Z', '2026-11-27T03:25:00Z'] };

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    userId: 'user-1',
    slotKey: 'thu-18',
    scheduledStart: new Date('2026-11-27T02:00:00Z'),
    scheduledEnd: new Date('2026-11-27T04:00:00Z'),
    status: 'ACTIVE',
    plan: 'Send 5 applications',
    summary: null,
    wrapUpAt: null,
    endedAt: null,
    livekitRoom: 'dw-s1',
    screenShareOn: true,
    nextScreenCheckAt: new Date('2026-11-27T03:30:00Z'),
    pendingShareChoice: false,
    firstCheckOnTrack: null,
    messages: [],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: NOW });
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(row());
  db.deepWorkSession.updateMany.mockResolvedValue({ count: 1 });
});
afterEach(() => jest.useRealTimers());

describe('POST /screen-check', () => {
  it('stores the verdict, posts the on-track question, and schedules the next check', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row());
    mockCheck.mockResolvedValue({ onTrack: true, note: 'Applying on Greenhouse', message: 'Nice, 3 applications in.' });
    const res = await screenCheck(post('screen-check', goodBody), params);
    expect(res.status).toBe(200);
    expect(db.deepWorkSession.updateMany.mock.calls[0][0].data.nextScreenCheckAt.toISOString()).toBe('2026-11-27T04:00:00.000Z');
    expect(db.deepWorkScreenCheck.create.mock.calls[0][0].data).toMatchObject({ onTrack: true, note: 'Applying on Greenhouse', frameCount: 2 });
    expect(db.deepWorkMessage.create.mock.calls[0][0].data.content).toMatch(/turn screen sharing off\?$/);
    expect(db.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { pendingShareChoice: true, firstCheckOnTrack: true } });
    // The image goes to Claude and nowhere else.
    expect(JSON.stringify(db.deepWorkScreenCheck.create.mock.calls)).not.toContain('QUJD');
  });

  it('tells a drifted student, offers optional sharing, and records the 30-minute result', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row());
    mockCheck.mockResolvedValue({ onTrack: false, note: 'YouTube', message: 'You seem to have drifted from your plan.' });
    await screenCheck(post('screen-check', goodBody), params);
    expect(db.deepWorkMessage.create.mock.calls[0][0].data.content).toContain("It's up to you.");
    expect(db.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { pendingShareChoice: true, firstCheckOnTrack: false } });
    expect(onDriftedAtFirstCheck).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), 'You seem to have drifted from your plan.');
  });

  it('only sends the Slack drift nudge at the 30-minute check', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ firstCheckOnTrack: true }));
    mockCheck.mockResolvedValue({ onTrack: false, note: 'x', message: 'Drifted.' });
    await screenCheck(post('screen-check', goodBody), params);
    expect(onDriftedAtFirstCheck).not.toHaveBeenCalled();
  });

  it('keeps the 30-minute result on later checks', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ firstCheckOnTrack: false }));
    mockCheck.mockResolvedValue({ onTrack: true, note: 'Back on it', message: 'Nice.' });
    await screenCheck(post('screen-check', goodBody), params);
    expect(db.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { pendingShareChoice: true } });
  });

  it('refuses a check that is not due', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ nextScreenCheckAt: new Date('2026-11-27T03:45:00Z') }));
    expect((await screenCheck(post('screen-check', goodBody), params)).status).toBe(409);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('refuses when sharing is off or the session is wrapping up', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: false }));
    expect((await screenCheck(post('screen-check', goodBody), params)).status).toBe(409);
    db.deepWorkSession.findUnique.mockResolvedValue(row({ status: 'WRAPPING_UP' }));
    expect((await screenCheck(post('screen-check', goodBody), params)).status).toBe(409);
  });

  it('runs once when two tabs send the same check', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row());
    db.deepWorkSession.updateMany.mockResolvedValue({ count: 0 });
    expect((await screenCheck(post('screen-check', goodBody), params)).status).toBe(409);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('skips the AI call when there is no plan yet', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ plan: null }));
    const res = await screenCheck(post('screen-check', goodBody), params);
    expect((await res.json()).skipped).toBe(true);
    expect(mockCheck).not.toHaveBeenCalled();
    expect(db.deepWorkSession.updateMany).toHaveBeenCalled();
  });

  it('rejects a bad image', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row());
    expect((await screenCheck(post('screen-check', { ...goodBody, image: 'hello' }), params)).status).toBe(400);
  });
});

describe('POST /screen-share', () => {
  it('schedules the first check when sharing starts', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: false, nextScreenCheckAt: null }));
    await screenShare(post('screen-share', { action: 'started', at: NOW.getTime() }), params);
    const data = db.deepWorkSession.update.mock.calls[0][0].data;
    expect(data.screenShareOn).toBe(true);
    expect(data.screenShareStartedAt).toBeInstanceOf(Date);
    expect(data.screenShareLastStartedAt).toEqual(NOW);
    expect(data.nextScreenCheckAt.toISOString()).toBe('2026-11-27T04:00:00.000Z');
    expect(onScreenShareStarted).toHaveBeenCalledWith('s1');
    expect(data.screenShareStoppedAt).toBeNull();
  });

  describe('stopping during the first 30 minutes', () => {
    beforeEach(() => {
      process.env.LIVEKIT_URL = 'wss://x';
      process.env.LIVEKIT_API_KEY = 'k';
      process.env.LIVEKIT_API_SECRET = 's';
    });
    afterEach(() => {
      delete process.env.LIVEKIT_URL;
      delete process.env.LIVEKIT_API_KEY;
      delete process.env.LIVEKIT_API_SECRET;
    });

    it('records the early stop and queues the nudge', async () => {
      db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: true, firstCheckOnTrack: null }));
      await screenShare(post('screen-share', { action: 'stopped' }), params);
      const data = db.deepWorkSession.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ screenShareOn: false, screenShareStoppedAt: expect.any(Date), stoppedSharingEarlyAt: expect.any(Date) });
      expect(onScreenShareStoppedEarly).toHaveBeenCalled();
    });

    it('keeps the first early stop time', async () => {
      db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: true, stoppedSharingEarlyAt: new Date('2026-11-27T02:20:00Z') }));
      await screenShare(post('screen-share', { action: 'stopped' }), params);
      expect(db.deepWorkSession.update.mock.calls[0][0].data).not.toHaveProperty('stoppedSharingEarlyAt');
    });

    it('ignores a stop after the 30-minute check, or a repeat stop while not sharing', async () => {
      db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: true, firstCheckOnTrack: true }));
      await screenShare(post('screen-share', { action: 'stopped' }), params);
      expect(db.deepWorkSession.update.mock.calls.map((c) => c[0].data)).toEqual([{ screenShareOn: false }]);
      db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: false }));
      await screenShare(post('screen-share', { action: 'stopped' }), params);
      expect(db.deepWorkSession.update).toHaveBeenCalledTimes(1);
      expect(onScreenShareStoppedEarly).not.toHaveBeenCalled();
    });

    it('ignores a late stop issued before a newer started (leave/rejoin race)', async () => {
      const lastStarted = NOW.getTime();
      db.deepWorkSession.findUnique.mockResolvedValue(
        row({
          screenShareOn: true,
          firstCheckOnTrack: null,
          screenShareLastStartedAt: new Date(lastStarted),
        })
      );
      await screenShare(post('screen-share', { action: 'stopped', at: lastStarted - 5_000 }), params);
      expect(db.deepWorkSession.update).not.toHaveBeenCalled();
      expect(onScreenShareStoppedEarly).not.toHaveBeenCalled();
    });

    it('still records a stop from the current share instance', async () => {
      const lastStarted = NOW.getTime() - 1_000;
      db.deepWorkSession.findUnique.mockResolvedValue(
        row({
          screenShareOn: true,
          firstCheckOnTrack: null,
          screenShareLastStartedAt: new Date(lastStarted),
        })
      );
      await screenShare(post('screen-share', { action: 'stopped', at: lastStarted + 500 }), params);
      expect(db.deepWorkSession.update.mock.calls[0][0].data).toMatchObject({
        screenShareOn: false,
        screenShareStoppedAt: expect.any(Date),
      });
      expect(onScreenShareStoppedEarly).toHaveBeenCalled();
    });
  });

  it('keeps a pending check after a refresh', async () => {
    const pending = new Date('2026-11-27T03:40:00Z');
    db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: false, nextScreenCheckAt: pending, screenShareStartedAt: new Date('2026-11-27T03:10:00Z') }));
    await screenShare(post('screen-share', { action: 'started', at: NOW.getTime() }), params);
    expect(db.deepWorkSession.update.mock.calls[0][0].data.nextScreenCheckAt).toBe(pending);
    // The first share time stays as it was
    expect(db.deepWorkSession.update.mock.calls[0][0].data).not.toHaveProperty('screenShareStartedAt');
    expect(db.deepWorkSession.update.mock.calls[0][0].data.screenShareLastStartedAt).toEqual(NOW);
  });

  it('gives an overdue check one frame interval instead of skipping it', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ screenShareOn: false, nextScreenCheckAt: new Date('2026-11-27T03:00:00Z') }));
    await screenShare(post('screen-share', { action: 'started' }), params);
    expect(db.deepWorkSession.update.mock.calls[0][0].data.nextScreenCheckAt.toISOString()).toBe('2026-11-27T03:35:00.000Z');
  });

  it('turns sharing off when the student chooses to', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ pendingShareChoice: true }));
    await screenShare(post('screen-share', { action: 'turn_off' }), params);
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toEqual({ pendingShareChoice: false, screenShareOn: false });
    expect(db.deepWorkMessage.create).toHaveBeenCalledTimes(2);
  });

  it('ignores a choice when no question is pending', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row({ pendingShareChoice: false }));
    await screenShare(post('screen-share', { action: 'keep' }), params);
    expect(db.deepWorkMessage.create).not.toHaveBeenCalled();
  });

  it('rejects unknown actions', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(row());
    expect((await screenShare(post('screen-share', { action: 'explode' }), params)).status).toBe(400);
  });
});
