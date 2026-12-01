const tx = {
  $executeRaw: jest.fn(() => Promise.resolve(0)),
  deepWorkPairingRound: { findUnique: jest.fn(), create: jest.fn() },
  deepWorkSession: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  deepWorkPod: { create: jest.fn(), findMany: jest.fn(), deleteMany: jest.fn() },
};

jest.mock('@/db', () => ({
  prisma: {
    deepWorkSession: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
    user: { findUnique: jest.fn() },
    $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  },
}));

import { ensurePod, podPayload } from '@/app/lib/deep-work/pods';
import { prisma } from '@/db';

const db = prisma as unknown as {
  deepWorkSession: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock };
  user: { findUnique: jest.Mock };
  $transaction: jest.Mock;
};

const START = new Date('2026-12-02T03:00:00Z');
const END = new Date('2026-12-02T05:00:00Z');
const at = (minutesAfterStart: number) => new Date(START.getTime() + minutesAfterStart * 60_000);

function session(overrides: Record<string, unknown> = {}) {
  return { id: 'me', slotKey: 'tue-19', scheduledStart: START, status: 'ACTIVE', podId: null, ...overrides };
}

function podRow(id: string, members: Array<[string, string]>) {
  return { id, sessions: members.map(([sid, status]) => ({ id: sid, status, scheduledEnd: END })) };
}

const ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV, LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' };
  tx.deepWorkPairingRound.findUnique.mockResolvedValue({ id: 'round' });
  tx.deepWorkPod.findMany.mockResolvedValue([]);
});

afterAll(() => {
  process.env = ENV;
});

describe('ensurePod', () => {
  it('does nothing without LiveKit', async () => {
    delete process.env.LIVEKIT_URL;
    await ensurePod('me', at(1));
    expect(db.deepWorkSession.findUnique).not.toHaveBeenCalled();
  });

  it('waits before the slot starts (students are shuffled at the start)', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session());
    await ensurePod('me', at(-5));
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('never re-pairs a student an instructor removed from their pod', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p1', podRemovedAt: at(15) }));
    await ensurePod('me', at(30));
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('does nothing once the session is wrapping up or done', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session({ status: 'WRAPPING_UP' }));
    await ensurePod('me', at(30));
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('at the start, shuffles everyone who joined early into pods, once, under a lock', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session());
    tx.deepWorkPairingRound.findUnique.mockResolvedValue(null);
    tx.deepWorkSession.findMany.mockResolvedValue([{ id: 'me' }, { id: 's2' }, { id: 's3' }, { id: 's4' }, { id: 's5' }]);
    // After the shuffle, this session is in a pod with partners.
    tx.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p-me' }));
    tx.deepWorkPod.findMany.mockResolvedValue([podRow('p-me', [['me', 'ACTIVE'], ['s2', 'ACTIVE']])]);

    await ensurePod('me', at(0), () => 0.5);

    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(tx.deepWorkSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { slotKey: 'tue-19', scheduledStart: START, status: 'ACTIVE', podId: null } })
    );
    // 5 students: a pair and a trio.
    expect(tx.deepWorkPod.create).toHaveBeenCalledTimes(2);
    const groups = tx.deepWorkSession.updateMany.mock.calls.map((c) => c[0].where.id.in.length).sort();
    expect(groups).toEqual([2, 3]);
    expect(tx.deepWorkPod.create.mock.calls[0][0].data.livekitRoom).toMatch(/^dwp-/);
    expect(tx.deepWorkPairingRound.create).toHaveBeenCalledWith({ data: { slotKey: 'tue-19', scheduledStart: START } });
    expect(tx.deepWorkSession.update).not.toHaveBeenCalled();
  });

  it("doesn't shuffle twice", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p1' }));
    tx.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p1' }));
    tx.deepWorkPod.findMany.mockResolvedValue([podRow('p1', [['me', 'ACTIVE'], ['s2', 'ACTIVE']])]);
    await ensurePod('me', at(3));
    expect(tx.deepWorkSession.findMany).not.toHaveBeenCalled();
    expect(tx.deepWorkPairingRound.create).not.toHaveBeenCalled();
  });

  it('pairs a late joiner with someone waiting alone', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session());
    tx.deepWorkSession.findUnique.mockResolvedValue(session());
    tx.deepWorkPod.findMany.mockResolvedValue([
      podRow('p1', [['s1', 'ACTIVE'], ['s2', 'ACTIVE']]),
      podRow('p2', [['s3', 'ACTIVE']]),
    ]);
    await ensurePod('me', at(4));
    expect(tx.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 'me' }, data: { podId: 'p2' } });
  });

  it('starts a new pod for a late joiner when nobody is waiting', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session());
    tx.deepWorkSession.findUnique.mockResolvedValue(session());
    tx.deepWorkPod.findMany.mockResolvedValue([podRow('p1', [['s1', 'ACTIVE'], ['s2', 'ACTIVE']])]);
    await ensurePod('me', at(4));
    expect(tx.deepWorkPod.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ slotKey: 'tue-19', scheduledStart: START }),
    });
    expect(tx.deepWorkSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['me'] } } })
    );
  });

  it('at 10 minutes, moves a student still alone into a pair and removes their empty pod', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'mine' }));
    tx.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'mine' }));
    tx.deepWorkPod.findMany.mockResolvedValue([
      podRow('mine', [['me', 'ACTIVE']]),
      podRow('p1', [['s1', 'ACTIVE'], ['s2', 'ACTIVE']]),
    ]);
    await ensurePod('me', at(10));
    expect(tx.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 'me' }, data: { podId: 'p1' } });
    expect(tx.deepWorkPod.deleteMany).toHaveBeenCalledWith({ where: { id: 'mine', sessions: { none: {} } } });
  });

  it('leaves a student whose partner left alone in their pod', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p1' }));
    tx.deepWorkSession.findUnique.mockResolvedValue(session({ podId: 'p1' }));
    tx.deepWorkPod.findMany.mockResolvedValue([
      podRow('p1', [['me', 'ACTIVE'], ['gone', 'COMPLETED']]),
      podRow('p2', [['s3', 'ACTIVE'], ['s4', 'ACTIVE']]),
    ]);
    await ensurePod('me', at(40));
    expect(tx.deepWorkSession.update).not.toHaveBeenCalled();
    expect(tx.deepWorkPod.create).not.toHaveBeenCalled();
  });

  it('pairs practice sessions right away, without a start shuffle', async () => {
    const practice = session({ slotKey: 'practice', scheduledStart: at(-30) });
    db.deepWorkSession.findUnique.mockResolvedValue(practice);
    tx.deepWorkSession.findUnique.mockResolvedValue(practice);
    tx.deepWorkPod.findMany.mockResolvedValue([podRow('pp', [['other', 'ACTIVE']])]);
    await ensurePod('me', at(0));
    expect(tx.deepWorkPairingRound.findUnique).not.toHaveBeenCalled();
    expect(tx.deepWorkPod.findMany.mock.calls[0][0].where.slotKey).toBe('practice');
    expect(tx.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 'me' }, data: { podId: 'pp' } });
  });
});

describe('podPayload', () => {
  function row(overrides: Record<string, unknown> = {}) {
    return { slotKey: 'tue-19', scheduledStart: START, status: 'ACTIVE', pod: null, ...overrides };
  }

  beforeEach(() => {
    db.user.findUnique.mockResolvedValue({ podNoticeSeenAt: null });
  });

  it('says the student is waiting for the start before the slot begins', async () => {
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(row());
    const payload = await podPayload('me', 'user-me', at(-5));
    expect(payload).toMatchObject({ enabled: true, state: 'waiting_for_start', room: null, partners: [], noticeSeen: false });
    expect(payload.pairsAtIso).toBe(START.toISOString());
  });

  it('says the student is waiting for a partner when alone after the start', async () => {
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(
      row({ pod: { livekitRoom: 'dwp-mine', sessions: [{ id: 'me', status: 'ACTIVE', scheduledEnd: END, user: { id: 'user-me', name: 'Me' } }] } })
    );
    expect(await podPayload('me', 'user-me', at(2))).toMatchObject({ state: 'waiting_for_partner', room: 'dwp-mine' });
  });

  it('lists partners by first name with their LiveKit identity, and whether they left', async () => {
    db.user.findUnique.mockResolvedValue({ podNoticeSeenAt: new Date() });
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(
      row({
        pod: {
          livekitRoom: 'dwp-p1',
          sessions: [
            { id: 'me', status: 'ACTIVE', scheduledEnd: END, user: { id: 'user-me', name: 'Me' } },
            { id: 's2', status: 'ACTIVE', scheduledEnd: END, user: { id: 'user-2', name: 'Maya Chen' } },
            { id: 's3', status: 'COMPLETED', scheduledEnd: END, user: { id: 'user-3', name: null } },
          ],
        },
      })
    );
    const payload = await podPayload('me', 'user-me', at(20));
    expect(payload).toMatchObject({ state: 'paired', room: 'dwp-p1', noticeSeen: true });
    expect(payload.partners).toEqual([
      { identity: 'user-2', name: 'Maya', active: true },
      { identity: 'user-3', name: 'Your partner', active: false },
    ]);
  });

  it('shows a removed partner as gone, and a removed student as solo with no room', async () => {
    const pod = {
      livekitRoom: 'dwp-p1',
      sessions: [
        { id: 'me', status: 'ACTIVE', scheduledEnd: END, podRemovedAt: null, user: { id: 'user-me', name: 'Me' } },
        { id: 's2', status: 'ACTIVE', scheduledEnd: END, podRemovedAt: at(15), user: { id: 'user-2', name: 'Maya' } },
      ],
    };
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(row({ pod }));
    const mine = await podPayload('me', 'user-me', at(20));
    expect(mine).toMatchObject({ state: 'paired', removedByInstructor: false });
    expect(mine.partners).toEqual([{ identity: 'user-2', name: 'Maya', active: false }]);

    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(row({ pod, podRemovedAt: at(15) }));
    expect(await podPayload('s2', 'user-2', at(20))).toMatchObject({
      state: 'solo',
      room: null,
      partners: [],
      removedByInstructor: true,
    });
  });

  it('is turned off without LiveKit', async () => {
    delete process.env.LIVEKIT_URL;
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(row());
    expect(await podPayload('me', 'user-me', at(2))).toMatchObject({ enabled: false, state: 'solo' });
  });
});
