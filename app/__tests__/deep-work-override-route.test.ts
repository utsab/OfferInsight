jest.mock('@/db', () => ({
  prisma: {
    deepWorkSlotSignup: { findMany: jest.fn() },
    deepWorkOverride: { findMany: jest.fn(), upsert: jest.fn(), delete: jest.fn() },
    deepWorkSession: { findFirst: jest.fn() },
  },
}));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/deep-work/notifications', () => ({ syncPreSessionReminders: jest.fn() }));

import { NextRequest } from 'next/server';
import { DELETE, POST } from '@/app/api/deep-work/schedule/override/route';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { syncPreSessionReminders } from '@/app/lib/deep-work/notifications';
import { prisma } from '@/db';

const db = prisma as unknown as {
  deepWorkSlotSignup: { findMany: jest.Mock };
  deepWorkOverride: Record<'findMany' | 'upsert' | 'delete', jest.Mock>;
  deepWorkSession: { findFirst: jest.Mock };
};

const NOW = new Date('2026-11-30T18:00:00Z'); // Monday 10 AM PST
const MON = '2026-12-01T03:00:00.000Z';
const WED = '2026-12-02T22:00:00.000Z';
const URL_BASE = 'http://localhost/api/deep-work/schedule/override';
const call = (method: 'POST' | 'DELETE', body: unknown, url = URL_BASE) =>
  (method === 'POST' ? POST : DELETE)(new NextRequest(url, { method, body: JSON.stringify(body) }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: NOW });
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'mon-19' }, { slotKey: 'thu-18' }]);
  db.deepWorkOverride.findMany.mockResolvedValue([]);
  db.deepWorkSession.findFirst.mockResolvedValue(null);
});
afterEach(() => jest.useRealTimers());

describe('POST /api/deep-work/schedule/override', () => {
  it('skips one week and resyncs Slack reminders', async () => {
    const res = await call('POST', { originalStart: MON, action: 'skip' });
    expect(res.status).toBe(200);
    expect(db.deepWorkOverride.upsert).toHaveBeenCalledWith({
      where: { userId_originalStart: { userId: 'user-1', originalStart: new Date(MON) } },
      create: { userId: 'user-1', originalStart: new Date(MON), originalSlotKey: 'mon-19', newSlotKey: null, newStart: null },
      update: { originalSlotKey: 'mon-19', newSlotKey: null, newStart: null },
    });
    expect(syncPreSessionReminders).toHaveBeenCalledWith('user-1', ['mon-19', 'thu-18'], NOW);
    expect((await res.json()).weekChanges).toBeDefined();
  });

  it('moves one week to an open slot the same week', async () => {
    const res = await call('POST', { originalStart: MON, action: 'move', newSlotKey: 'wed-14', newStart: WED });
    expect(res.status).toBe(200);
    expect(db.deepWorkOverride.upsert.mock.calls[0][0].update).toEqual({
      originalSlotKey: 'mon-19',
      newSlotKey: 'wed-14',
      newStart: new Date(WED),
    });
  });

  it('refuses a move into another week', async () => {
    const res = await call('POST', { originalStart: MON, action: 'move', newSlotKey: 'wed-14', newStart: '2026-12-09T22:00:00.000Z' });
    expect(res.status).toBe(400);
    expect(db.deepWorkOverride.upsert).not.toHaveBeenCalled();
  });

  it('refuses once the student has joined', async () => {
    db.deepWorkSession.findFirst.mockResolvedValue({ id: 's1' });
    const res = await call('POST', { originalStart: MON, action: 'skip' });
    expect(res.status).toBe(409);
  });

  it('refuses the instructor userId parameter', async () => {
    const res = await call('POST', { originalStart: MON, action: 'skip' }, `${URL_BASE}?userId=u2`);
    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/deep-work/schedule/override', () => {
  it('undoes a skip', async () => {
    db.deepWorkOverride.findMany.mockResolvedValueOnce([
      { originalSlotKey: 'mon-19', originalStart: new Date(MON), newSlotKey: null, newStart: null },
    ]);
    const res = await call('DELETE', { originalStart: MON });
    expect(res.status).toBe(200);
    expect(db.deepWorkOverride.delete).toHaveBeenCalledWith({
      where: { userId_originalStart: { userId: 'user-1', originalStart: new Date(MON) } },
    });
    expect(syncPreSessionReminders).toHaveBeenCalled();
  });

  it('404s when the week was never changed', async () => {
    const res = await call('DELETE', { originalStart: MON });
    expect(res.status).toBe(404);
  });
});
