jest.mock('@/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), update: jest.fn() },
    monthlyActionItem: { findMany: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));
jest.mock('@/app/lib/instructor-auth', () => ({ getInstructorSession: jest.fn() }));
jest.mock('@/app/lib/deep-work/action-items', () => ({ syncMentoringNotes: jest.fn() }));

import { NextRequest } from 'next/server';
import { GET, POST, PUT } from '@/app/api/instructor/students/[userId]/mentoring-notes/route';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { syncMentoringNotes } from '@/app/lib/deep-work/action-items';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: Record<'findUnique' | 'update', jest.Mock>;
  monthlyActionItem: Record<'findMany' | 'updateMany', jest.Mock>;
};
const mockSession = getInstructorSession as jest.Mock;
const mockSync = syncMentoringNotes as jest.Mock;
const URL_ = 'https://docs.google.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI/edit';
const BASE = 'http://localhost/api/instructor/students/user-1/mentoring-notes';
const params = { params: Promise.resolve({ userId: 'user-1' }) };
const put = (body: unknown) => PUT(new NextRequest(BASE, { method: 'PUT', body: JSON.stringify(body) }), params);

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockResolvedValue({ id: 'i1', role: 'ADMIN' });
  db.user.findUnique.mockResolvedValue({
    mentoringNotesUrl: URL_,
    mentoringNotesSyncedAt: new Date('2026-11-30T20:00:00Z'),
    mentoringNotesError: null,
  });
  db.monthlyActionItem.findMany.mockResolvedValue([
    {
      id: 'a1',
      text: 'Watch the video',
      sourceMeetingDate: new Date('2026-11-17T12:00:00Z'),
      attemptedAt: new Date('2026-11-20T03:00:00Z'),
      attemptedNote: 'Session plan: watch it',
    },
  ]);
  mockSync.mockResolvedValue({ status: 'updated', itemCount: 1 });
});

describe('GET mentoring notes', () => {
  it('returns the link, last read time and active items', async () => {
    const res = await GET(new NextRequest(BASE), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: URL_,
      syncedAt: '2026-11-30T20:00:00.000Z',
      error: null,
      items: [
        {
          id: 'a1',
          text: 'Watch the video',
          sourceMeetingDate: '2026-11-17T12:00:00.000Z',
          attemptedAt: '2026-11-20T03:00:00.000Z',
          attemptedNote: 'Session plan: watch it',
        },
      ],
    });
    expect(db.monthlyActionItem.findMany.mock.calls[0][0].where).toEqual({ userId: 'user-1', active: true });
  });

  it('requires an instructor', async () => {
    mockSession.mockResolvedValue(null);
    expect((await GET(new NextRequest(BASE), params)).status).toBe(401);
  });
});

describe('PUT mentoring notes link', () => {
  it('saves a new link, retires the old items and reads the doc', async () => {
    db.user.findUnique.mockResolvedValueOnce({ mentoringNotesUrl: null });
    const res = await put({ url: ` ${URL_} ` });
    expect(res.status).toBe(200);
    expect(db.user.update.mock.calls[0][0].data).toEqual({
      mentoringNotesUrl: URL_,
      mentoringNotesHash: null,
      mentoringNotesSyncedAt: null,
      mentoringNotesError: null,
    });
    expect(db.monthlyActionItem.updateMany).toHaveBeenCalledWith({ where: { userId: 'user-1', active: true }, data: { active: false } });
    expect(mockSync).toHaveBeenCalledWith('user-1');
  });

  it('re-reads without resetting when the link is unchanged', async () => {
    await put({ url: URL_ });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(mockSync).toHaveBeenCalled();
  });

  it('clears the link with an empty url', async () => {
    await put({ url: '' });
    expect(db.user.update.mock.calls[0][0].data.mentoringNotesUrl).toBeNull();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('rejects non-Docs links and read-only instructors', async () => {
    expect((await put({ url: 'https://example.com/notes' })).status).toBe(400);
    mockSession.mockResolvedValue({ id: 'i2', role: 'READ_ONLY' });
    expect((await put({ url: URL_ })).status).toBe(403);
  });
});

describe('POST refresh', () => {
  it('re-reads the doc', async () => {
    const res = await POST(new NextRequest(BASE, { method: 'POST' }), params);
    expect(res.status).toBe(200);
    expect(mockSync).toHaveBeenCalledWith('user-1');
  });

  it('needs a saved link', async () => {
    mockSync.mockResolvedValue({ status: 'no-link' });
    expect((await POST(new NextRequest(BASE, { method: 'POST' }), params)).status).toBe(400);
  });
});
