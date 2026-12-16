jest.mock('@/db', () => ({
  prisma: {
    deepWorkOverride: { findMany: jest.fn(() => Promise.resolve([])) },
    user: { findUnique: jest.fn() },
    deepWorkSlotSignup: { findMany: jest.fn() },
    deepWorkSession: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    deepWorkMessage: { create: jest.fn(), findMany: jest.fn() },
    deepWorkScreenCheck: { count: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));
jest.mock('@/app/lib/deep-work/notifications', () => ({
  onPlanSaved: jest.fn(() => Promise.resolve()),
  onSummarySaved: jest.fn(() => Promise.resolve()),
  onSessionJoined: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/deep-work/ai-host', () => ({ runHostTurn: jest.fn(), anthropicConfigured: jest.fn(() => true) }));
jest.mock('@/app/lib/deep-work/action-items', () => ({
  actionItemsForHost: jest.fn(),
  markItemsAttempted: jest.fn(),
  notesSyncDue: jest.requireActual('@/app/lib/deep-work/action-items').notesSyncDue,
  syncMentoringNotes: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { POST as join } from '@/app/api/deep-work/sessions/join/route';
import { POST as postMessage } from '@/app/api/deep-work/sessions/[id]/messages/route';
import { POST as end } from '@/app/api/deep-work/sessions/[id]/end/route';
import { POST as checkIn } from '@/app/api/deep-work/sessions/[id]/check-in/route';
import { onPlanSaved } from '@/app/lib/deep-work/notifications';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { runHostTurn } from '@/app/lib/deep-work/ai-host';
import { actionItemsForHost, markItemsAttempted, syncMentoringNotes } from '@/app/lib/deep-work/action-items';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock };
  deepWorkSlotSignup: { findMany: jest.Mock };
  deepWorkSession: Record<'findUnique' | 'findUniqueOrThrow' | 'findFirst' | 'create' | 'update' | 'updateMany', jest.Mock>;
  deepWorkMessage: Record<'create' | 'findMany', jest.Mock>;
  deepWorkScreenCheck: { count: jest.Mock };
};
const mockHost = runHostTurn as jest.Mock;
const mockItems = actionItemsForHost as jest.Mock;
const mockMark = markItemsAttempted as jest.Mock;
const mockSync = syncMentoringNotes as jest.Mock;

const BASE = 'http://localhost/api/deep-work/sessions';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url: string, body?: unknown) =>
  new NextRequest(url, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    userId: 'user-1',
    slotKey: 'thu-18',
    scheduledStart: new Date('2026-11-27T02:00:00Z'),
    scheduledEnd: new Date('2026-11-27T04:00:00Z'),
    status: 'ACTIVE',
    plan: null,
    summary: null,
    wrapUpAt: null,
    endedAt: null,
    livekitRoom: 'dw-s1',
    firstCheckOnTrack: null,
    messages: [],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.user.findUnique.mockResolvedValue({ name: 'Sam Lee' });
  db.deepWorkMessage.findMany.mockResolvedValue([]);
  db.deepWorkScreenCheck.count.mockResolvedValue(0);
  mockItems.mockResolvedValue([]);
  mockSync.mockResolvedValue({ status: 'unchanged' });
  delete process.env.LIVEKIT_URL;
});

describe('POST /api/deep-work/sessions/join', () => {
  it('refuses outside the join window', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T01:30:00Z') });
    db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'thu-18' }]);
    const res = await join(req(`${BASE}/join`, {}));
    expect(res.status).toBe(409);
    expect(db.deepWorkSession.create).not.toHaveBeenCalled();
  });

  it('creates the session with the opening message 10 minutes early', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T01:52:00Z') });
    db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'thu-18' }]);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    const res = await join(req(`${BASE}/join`, {}));
    expect(res.status).toBe(200);
    const data = db.deepWorkSession.create.mock.calls[0][0].data;
    expect(data.scheduledStart.toISOString()).toBe('2026-11-27T02:00:00.000Z');
    expect(data.livekitRoom).toBe(`dw-${data.id}`);
    expect(data.messages.create.content).toMatch(/^Hi Sam!/);
    expect((await res.json()).sessionId).toBe(data.id);
  });

  it('adds the notes link and already-attempted action items to the opener, and re-reads stale notes', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T01:52:00Z') });
    db.user.findUnique.mockResolvedValue({
      name: 'Sam Lee',
      mentoringNotesUrl: 'https://docs.google.com/document/d/abcdefghijklmnopqrstuvwxyz/edit',
      mentoringNotesSyncedAt: new Date('2026-11-26T01:00:00Z'),
    });
    mockItems.mockResolvedValue([
      { id: 'i1', text: 'Watch the video on finding an issue', attempted: true },
      { id: 'i2', text: 'Explore the Discord community', attempted: false },
    ]);
    db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'thu-18' }]);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    await join(req(`${BASE}/join`, {}));
    const opener = db.deepWorkSession.create.mock.calls[0][0].data.messages.create.content;
    expect(opener).toContain('✓ Watch the video on finding an issue');
    expect(opener).not.toContain('Explore the Discord');
    expect(opener).toContain('https://docs.google.com/document/d/abcdefghijklmnopqrstuvwxyz/edit');
    expect(mockSync).toHaveBeenCalledWith('user-1');
  });

  it('keeps the plain opener and skips the notes sync without a notes link', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T01:52:00Z') });
    db.user.findUnique.mockResolvedValue({ name: 'Sam Lee', mentoringNotesUrl: null, mentoringNotesSyncedAt: null });
    db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'thu-18' }]);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    await join(req(`${BASE}/join`, {}));
    expect(db.deepWorkSession.create.mock.calls[0][0].data.messages.create.content).not.toContain('mentoring notes');
    expect(mockItems).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('reuses an existing session row', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-27T02:30:00Z') });
    db.deepWorkSlotSignup.findMany.mockResolvedValue([{ slotKey: 'thu-18' }]);
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    const res = await join(req(`${BASE}/join`, {}));
    expect((await res.json()).sessionId).toBe('s1');
    expect(db.deepWorkSession.create).not.toHaveBeenCalled();
  });

  it('refuses practice sessions unless practice mode is on or the page had ?practice_mode=true', async () => {
    delete process.env.DEEP_WORK_PRACTICE_MODE;
    expect((await join(req(`${BASE}/join`, { practice: true }))).status).toBe(403);
    expect((await join(req(`${BASE}/join`, { practice: true, practiceViaUrl: false }))).status).toBe(403);
    db.deepWorkSession.findFirst.mockResolvedValue(null);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    expect((await join(req(`${BASE}/join`, { practice: true, practiceViaUrl: true }))).status).toBe(200);
    expect(db.deepWorkSession.create.mock.calls[0][0].data).toMatchObject({ practiceScreenCheckMinutes: null, practiceShareReminderMinutes: null });
  });

  it('saves practice timings from the URL, clamped', async () => {
    db.deepWorkSession.findFirst.mockResolvedValue(null);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    await join(req(`${BASE}/join`, { practice: true, practiceViaUrl: true, screenCheckMinutes: '5', shareReminderMinutes: '100' }));
    const data = db.deepWorkSession.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ practiceScreenCheckMinutes: 5, practiceShareReminderMinutes: 30 });
    // No duration given: the usual 2 hours
    expect(data.scheduledEnd.getTime() - data.scheduledStart.getTime()).toBe(120 * 60_000);
  });

  it('sets the practice session length from ?duration_minutes, at least 6 minutes', async () => {
    db.deepWorkSession.findFirst.mockResolvedValue(null);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    await join(req(`${BASE}/join`, { practice: true, practiceViaUrl: true, durationMinutes: '20' }));
    await join(req(`${BASE}/join`, { practice: true, practiceViaUrl: true, durationMinutes: '2' }));
    const lengths = db.deepWorkSession.create.mock.calls.map(([{ data }]) => (data.scheduledEnd - data.scheduledStart) / 60_000);
    expect(lengths).toEqual([20, 6]);
  });

  it('starts a new practice session once the last one was ended', async () => {
    process.env.DEEP_WORK_PRACTICE_MODE = 'true';
    db.deepWorkSession.findFirst.mockResolvedValue(null);
    db.deepWorkSession.findUnique.mockResolvedValue(null);
    db.deepWorkSession.create.mockImplementation(({ data }) => Promise.resolve({ id: data.id }));
    const res = await join(req(`${BASE}/join`, { practice: true }));
    expect(res.status).toBe(200);
    // Only a still-running practice session is reused; one in wrap-up is not.
    expect(db.deepWorkSession.findFirst.mock.calls[0][0].where.status).toBe('ACTIVE');
    expect(db.deepWorkSession.create).toHaveBeenCalled();
    delete process.env.DEEP_WORK_PRACTICE_MODE;
  });

  it('refuses the instructor userId parameter', async () => {
    expect((await join(req(`${BASE}/join?userId=user-2`, {}))).status).toBe(403);
  });
});

describe('POST /api/deep-work/sessions/[id]/messages', () => {
  it('saves the plan the host captured', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ plan: 'Send 5 applications' }));
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'Go for it.', plan: 'Send 5 applications', summary: null });
    const res = await postMessage(req(`${BASE}/s1/messages`, { content: 'Send 5 applications' }), params('s1'));
    expect(res.status).toBe(200);
    expect(mockHost.mock.calls[0][0].phase).toBe('planning');
    expect(db.deepWorkMessage.create).toHaveBeenCalledWith({ data: { sessionId: 's1', role: 'STUDENT', content: 'Send 5 applications' } });
    expect(db.deepWorkSession.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { plan: 'Send 5 applications', planActionItemIds: [], planSavedAt: expect.any(Date) } });
    expect((onPlanSaved as jest.Mock).mock.calls[0][0]).toMatchObject({ id: 's1', planSavedAt: expect.any(Date) });
  });

  it('keeps the first planSavedAt when the plan changes later', async () => {
    const first = new Date('2026-11-27T02:10:00Z');
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ plan: 'Old', planSavedAt: first }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ plan: 'New' }));
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'OK.', plan: 'New', summary: null });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'New' }), params('s1'));
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toEqual({ plan: 'New', planActionItemIds: [] });
    expect(onPlanSaved).not.toHaveBeenCalled();
  });

  it('completes the session when the summary is captured', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP', plan: 'x' }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'COMPLETED' }));
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'Great work.', plan: null, summary: 'Sent 4 of 5.' });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'Sent 4' }), params('s1'));
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toMatchObject({ summary: 'Sent 4 of 5.', status: 'COMPLETED' });
  });

  it('passes action items to the host, saves matched ids and marks them attempted', async () => {
    const items = [{ id: 'i1', text: 'Watch the video', attempted: false }];
    mockItems.mockResolvedValue(items);
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow());
    mockHost.mockResolvedValue({ reply: 'Go.', plan: 'Watch the video', summary: null, actionItemIds: ['i1'], suggestedItems: false });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'Watch the video' }), params('s1'));
    expect(mockHost.mock.calls[0][0]).toMatchObject({ actionItems: items, itemsSuggested: false });
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toEqual({ plan: 'Watch the video', planActionItemIds: ['i1'], planSavedAt: expect.any(Date) });
    expect(mockMark.mock.calls[0][0]).toMatchObject({ userId: 'user-1', sessionId: 's1', itemIds: ['i1'], note: 'Session plan: Watch the video' });
  });

  it('saves the proposed plan when suggesting action items', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ plan: 'LeetCode' }));
    mockHost.mockResolvedValue({
      reply: 'Consider:\n• Watch the video',
      plan: 'LeetCode',
      summary: null,
      actionItemIds: [],
      suggestedItems: true,
    });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'LeetCode' }), params('s1'));
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toEqual({
      plan: 'LeetCode',
      planActionItemIds: [],
      planSavedAt: expect.any(Date),
      planNudgedAt: expect.any(Date),
    });
    expect(onPlanSaved).toHaveBeenCalled();
    expect(mockMark).not.toHaveBeenCalled();
  });

  it('falls back to the student message when a nudge leaves plan empty', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ plan: 'LeetCode' }));
    mockHost.mockResolvedValue({
      reply: 'Consider:\n• Watch the video',
      plan: null,
      summary: null,
      actionItemIds: [],
      suggestedItems: true,
    });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'LeetCode' }), params('s1'));
    expect(db.deepWorkSession.update.mock.calls[0][0].data).toEqual({
      plan: 'LeetCode',
      planActionItemIds: [],
      planSavedAt: expect.any(Date),
      planNudgedAt: expect.any(Date),
    });
    expect(onPlanSaved).toHaveBeenCalled();
  });

  it('tells the host it already suggested items', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ plan: 'LeetCode', planSavedAt: new Date(), planNudgedAt: new Date() }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow());
    mockHost.mockResolvedValue({ reply: 'OK, go.', plan: null, summary: null, actionItemIds: [], suggestedItems: false });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'I will keep my plan' }), params('s1'));
    expect(mockHost.mock.calls[0][0].itemsSuggested).toBe(true);
    expect(db.deepWorkSession.update).not.toHaveBeenCalled();
  });

  it('marks items from the summary attempted', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP', plan: 'x' }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'COMPLETED' }));
    mockHost.mockResolvedValue({ reply: 'Great.', plan: null, summary: 'Watched the video.', actionItemIds: ['i1'], suggestedItems: false });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'Watched it' }), params('s1'));
    expect(mockMark.mock.calls[0][0]).toMatchObject({ itemIds: ['i1'], note: 'Session summary: Watched the video.' });
  });

  it('ignores a plan change during the summary phase', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP' }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP' }));
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'What did you finish?', plan: 'new plan', summary: null });
    await postMessage(req(`${BASE}/s1/messages`, { content: 'hmm' }), params('s1'));
    expect(db.deepWorkSession.update).not.toHaveBeenCalled();
  });

  it("returns 404 for another student's session", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ userId: 'user-2' }));
    expect((await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'))).status).toBe(404);
  });

  it('refuses messages after the session is done', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'COMPLETED' }));
    expect((await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'))).status).toBe(409);
    expect(mockHost).not.toHaveBeenCalled();
  });

  it('keeps the student message and answers 502 when the AI call fails', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow());
    mockHost.mockRejectedValue(new Error('overloaded'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'));
    expect(res.status).toBe(502);
    expect(db.deepWorkMessage.create).toHaveBeenCalledTimes(1);
  });
});

describe('partner check-in (step 1)', () => {
  beforeEach(() => {
    process.env.LIVEKIT_URL = 'wss://x.livekit.cloud';
    process.env.LIVEKIT_API_KEY = 'k';
    process.env.LIVEKIT_API_SECRET = 's';
  });
  afterEach(() => {
    delete process.env.LIVEKIT_URL;
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
  });

  it('blocks the AI chat until the student checks in', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ checkInDoneAt: null }));
    const res = await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'));
    expect(res.status).toBe(409);
    expect(mockHost).not.toHaveBeenCalled();
  });

  it('allows the AI chat after check-in, without screen sharing', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ checkInDoneAt: new Date(), screenShareOn: false }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow());
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'ok', plan: null, summary: null });
    expect((await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'))).status).toBe(200);
  });

  it('skips the check-in for a student removed from their pod', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ checkInDoneAt: null, podRemovedAt: new Date() }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow());
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'ok', plan: null, summary: null });
    expect((await postMessage(req(`${BASE}/s1/messages`, { content: 'hi' }), params('s1'))).status).toBe(200);
  });

  it('never blocks the summary step', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP', checkInDoneAt: null }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP' }));
    mockHost.mockResolvedValue({ actionItemIds: [], suggestedItems: false, reply: 'What did you finish?', plan: null, summary: null });
    expect((await postMessage(req(`${BASE}/s1/messages`, { content: 'done' }), params('s1'))).status).toBe(200);
  });

  it('records the check-in once', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ checkInDoneAt: null }));
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ checkInDoneAt: new Date() }));
    expect((await checkIn(req(`${BASE}/s1/check-in`), params('s1'))).status).toBe(200);
    expect(db.deepWorkSession.update.mock.calls[0][0]).toEqual({ where: { id: 's1' }, data: { checkInDoneAt: expect.any(Date) } });

    db.deepWorkSession.update.mockClear();
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ checkInDoneAt: new Date() }));
    await checkIn(req(`${BASE}/s1/check-in`), params('s1'));
    expect(db.deepWorkSession.update).not.toHaveBeenCalled();
  });

  it('refuses a check-in after the session is done, or on someone else\'s session', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'COMPLETED' }));
    expect((await checkIn(req(`${BASE}/s1/check-in`), params('s1'))).status).toBe(409);
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ userId: 'user-2' }));
    expect((await checkIn(req(`${BASE}/s1/check-in`), params('s1'))).status).toBe(404);
  });
});

describe('POST /api/deep-work/sessions/[id]/end', () => {
  it('moves to wrap-up once and posts the summary question', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ plan: 'Send 5 applications' }));
    db.deepWorkSession.updateMany.mockResolvedValue({ count: 1 });
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP' }));
    const res = await end(req(`${BASE}/s1/end`), params('s1'));
    expect(res.status).toBe(200);
    expect(db.deepWorkSession.updateMany.mock.calls[0][0].where).toEqual({ id: 's1', status: 'ACTIVE' });
    expect(db.deepWorkMessage.create.mock.calls[0][0].data.content).toContain('"Send 5 applications"');
  });

  it('does not post the question twice when another tab already ended it', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    db.deepWorkSession.updateMany.mockResolvedValue({ count: 0 });
    db.deepWorkSession.findUniqueOrThrow.mockResolvedValue(sessionRow({ status: 'WRAPPING_UP' }));
    await end(req(`${BASE}/s1/end`), params('s1'));
    expect(db.deepWorkMessage.create).not.toHaveBeenCalled();
  });
});
