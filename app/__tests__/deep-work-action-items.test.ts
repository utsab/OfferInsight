jest.mock('@/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), updateMany: jest.fn() },
    monthlyActionItem: { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn(), create: jest.fn() },
    deepWorkSession: { findMany: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

import {
  buildExtractionRequest,
  markItemsAttempted,
  notesSyncDue,
  parseExtractionResponse,
  syncMentoringNotes,
  type ExtractionInput,
} from '../lib/deep-work/action-items';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: Record<'findUnique' | 'updateMany', jest.Mock>;
  monthlyActionItem: Record<'findMany' | 'updateMany' | 'update' | 'create', jest.Mock>;
  deepWorkSession: { findMany: jest.Mock };
};

const NOW = new Date('2026-11-30T22:00:00Z');
const URL_ = 'https://docs.google.com/document/d/1Jyrc7sZY3E4l-SIngTA9MICaurDAW9iBLj_lg_IvSfI/edit';
const NOTES = 'Nov 17, 2026\nWatch the video to find a new issue.\n\nNov 5, 2026\nExplore the Discord.\n\nOct 8, 2026\nPrivate older stuff';
const textResponse = (text: string) => ({ content: [{ type: 'text', text, citations: null }], stop_reason: 'end_turn' }) as never;
const fetchOk = () =>
  jest.fn().mockResolvedValue(new Response(NOTES, { headers: { 'content-type': 'text/plain; charset=utf-8' } }));

const input: ExtractionInput = {
  entries: [
    { date: new Date('2026-11-17T12:00:00Z'), heading: 'Nov 17, 2026', body: 'Watch the video.' },
    { date: new Date('2026-11-05T12:00:00Z'), heading: 'Nov 5, 2026', body: 'Explore the Discord.' },
  ],
  existing: [{ id: 'old1', text: 'Explore the Discord community' }],
  sessions: [{ id: 's1', date: new Date('2026-11-20T03:00:00Z'), plan: 'Look at Discord', summary: 'Joined the Discord' }],
};

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findUnique.mockResolvedValue({ mentoringNotesUrl: URL_, mentoringNotesHash: null });
  db.monthlyActionItem.findMany.mockResolvedValue([{ id: 'old1', text: 'Explore the Discord community', attemptedAt: null }]);
  db.deepWorkSession.findMany.mockResolvedValue([
    { id: 's1', scheduledStart: new Date('2026-11-20T03:00:00Z'), plan: 'Look at Discord', summary: 'Joined it' },
  ]);
});

describe('buildExtractionRequest', () => {
  it('sends the two entries, the current items and recent sessions', () => {
    const req = buildExtractionRequest(input);
    expect(req.model).toBe('claude-opus-5-5');
    expect(req.output_config?.format?.type).toBe('json_schema');
    const content = req.messages[0].content as string;
    expect(content).toContain('<entry number="1" date="Nov 17, 2026">');
    expect(content).toContain('- id old1: Explore the Discord community');
    expect(content).toContain('session s1 (Nov 20, 2026)');
    expect(req.system).toContain('Leave out: things the mentor will do');
  });
});

describe('parseExtractionResponse', () => {
  it('keeps valid ids, drops unknown or duplicate ones, and maps entries to dates', () => {
    const items = parseExtractionResponse(
      textResponse(
        JSON.stringify({
          items: [
            { text: 'Watch the video', entry: 1, existing_id: 'nope', attempted_session_id: '', attempted_note: '' },
            { text: 'Explore the Discord', entry: 2, existing_id: 'old1', attempted_session_id: 's1', attempted_note: 'Nov 20: joined' },
            { text: 'Same again', entry: 2, existing_id: 'old1', attempted_session_id: 'zzz', attempted_note: 'x' },
            { text: '  ', entry: 1, existing_id: '', attempted_session_id: '', attempted_note: '' },
          ],
        })
      ),
      input
    );
    expect(items).toEqual([
      { text: 'Watch the video', sourceMeetingDate: input.entries[0].date, existingId: null, attemptedSessionId: null, attemptedNote: null },
      { text: 'Explore the Discord', sourceMeetingDate: input.entries[1].date, existingId: 'old1', attemptedSessionId: 's1', attemptedNote: 'Nov 20: joined' },
      { text: 'Same again', sourceMeetingDate: input.entries[1].date, existingId: null, attemptedSessionId: null, attemptedNote: null },
    ]);
  });

  it('throws on refusals and bad JSON', () => {
    expect(() => parseExtractionResponse({ content: [], stop_reason: 'refusal' } as never, input)).toThrow();
    expect(() => parseExtractionResponse(textResponse('nope'), input)).toThrow();
  });
});

describe('syncMentoringNotes', () => {
  const api = (items: unknown[]) =>
    ({ beta: { messages: { create: jest.fn().mockResolvedValue(textResponse(JSON.stringify({ items }))) } } }) as never;

  it('does nothing without a link', async () => {
    db.user.findUnique.mockResolvedValue({ mentoringNotesUrl: null, mentoringNotesHash: null });
    await expect(syncMentoringNotes('u1', { now: NOW })).resolves.toEqual({ status: 'no-link' });
  });

  it('records a sharing error for the instructor', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('<html/>', { headers: { 'content-type': 'text/html' } }));
    const result = await syncMentoringNotes('u1', { now: NOW, fetchImpl });
    expect(result.status).toBe('error');
    expect(db.user.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'u1', mentoringNotesUrl: URL_ },
      data: { mentoringNotesSyncedAt: NOW, mentoringNotesError: expect.stringMatching(/Anyone with the link/) },
    });
  });

  it('extracts items, keeps matched ids, retires dropped items and stores the hash', async () => {
    const claude = api([
      { text: 'Watch the video to find a new issue', entry: 1, existing_id: '', attempted_session_id: '', attempted_note: '' },
      { text: 'Explore the Discord', entry: 2, existing_id: 'old1', attempted_session_id: 's1', attempted_note: 'Joined it' },
    ]);
    const result = await syncMentoringNotes('u1', { now: NOW, fetchImpl: fetchOk(), api: claude });
    expect(result).toEqual({ status: 'updated', itemCount: 2 });

    const sent = (claude as { beta: { messages: { create: jest.Mock } } }).beta.messages.create.mock.calls[0][0];
    expect(sent.messages[0].content).not.toContain('Private older stuff');
    expect(db.deepWorkSession.findMany.mock.calls[0][0].where.scheduledStart.gte).toEqual(new Date('2026-10-01T22:00:00Z'));

    expect(db.monthlyActionItem.updateMany.mock.calls[0][0]).toEqual({
      where: { userId: 'u1', active: true, id: { notIn: ['old1'] } },
      data: { active: false },
    });
    expect(db.monthlyActionItem.create.mock.calls[0][0].data).toMatchObject({ userId: 'u1', position: 0, text: 'Watch the video to find a new issue' });
    expect(db.monthlyActionItem.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'old1' },
      data: { position: 1, attemptedSessionId: 's1', attemptedAt: new Date('2026-11-20T03:00:00Z'), attemptedNote: 'Joined it' },
    });
    expect(db.user.updateMany.mock.calls[0][0].data.mentoringNotesHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never overwrites an existing attempt', async () => {
    db.monthlyActionItem.findMany.mockResolvedValue([
      { id: 'old1', text: 'Explore the Discord', attemptedAt: new Date('2026-11-10T00:00:00Z') },
    ]);
    const claude = api([{ text: 'Explore the Discord', entry: 2, existing_id: 'old1', attempted_session_id: 's1', attempted_note: 'x' }]);
    await syncMentoringNotes('u1', { now: NOW, fetchImpl: fetchOk(), api: claude });
    expect(db.monthlyActionItem.update.mock.calls[0][0].data.attemptedSessionId).toBeUndefined();
  });

  it('skips Claude when the newest entries are unchanged', async () => {
    const claude = api([]);
    await syncMentoringNotes('u1', { now: NOW, fetchImpl: fetchOk(), api: claude });
    const hash = db.user.updateMany.mock.calls[0][0].data.mentoringNotesHash;
    jest.clearAllMocks();
    db.user.findUnique.mockResolvedValue({ mentoringNotesUrl: URL_, mentoringNotesHash: hash });
    const result = await syncMentoringNotes('u1', { now: NOW, fetchImpl: fetchOk(), api: claude });
    expect(result).toEqual({ status: 'unchanged' });
    expect((claude as { beta: { messages: { create: jest.Mock } } }).beta.messages.create).not.toHaveBeenCalled();
  });

  it('keeps the old list and reports an error when Claude fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const claude = { beta: { messages: { create: jest.fn().mockRejectedValue(new Error('overloaded')) } } } as never;
    const result = await syncMentoringNotes('u1', { now: NOW, fetchImpl: fetchOk(), api: claude });
    expect(result.status).toBe('error');
    expect(db.monthlyActionItem.updateMany).not.toHaveBeenCalled();
    expect(db.user.updateMany.mock.calls[0][0].data.mentoringNotesHash).toBeUndefined();
  });

  it('reports a doc with no dated entries', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('no dates here', { headers: { 'content-type': 'text/plain' } }));
    const result = await syncMentoringNotes('u1', { now: NOW, fetchImpl });
    expect(result).toMatchObject({ status: 'error', error: expect.stringMatching(/No dated entries/) });
  });
});

describe('notesSyncDue / markItemsAttempted', () => {
  it('is due without a recent read', () => {
    expect(notesSyncDue({ mentoringNotesUrl: null, mentoringNotesSyncedAt: null }, NOW)).toBe(false);
    expect(notesSyncDue({ mentoringNotesUrl: URL_, mentoringNotesSyncedAt: null }, NOW)).toBe(true);
    expect(notesSyncDue({ mentoringNotesUrl: URL_, mentoringNotesSyncedAt: new Date('2026-11-30T20:00:00Z') }, NOW)).toBe(false);
    expect(notesSyncDue({ mentoringNotesUrl: URL_, mentoringNotesSyncedAt: new Date('2026-11-30T10:00:00Z') }, NOW)).toBe(true);
  });

  it('only marks items not attempted yet', async () => {
    await markItemsAttempted({ userId: 'u1', sessionId: 's9', itemIds: ['a', 'b'], note: 'Session plan: x', now: NOW });
    expect(db.monthlyActionItem.updateMany.mock.calls[0][0]).toEqual({
      where: { userId: 'u1', id: { in: ['a', 'b'] }, attemptedAt: null },
      data: { attemptedAt: NOW, attemptedSessionId: 's9', attemptedNote: 'Session plan: x' },
    });
    await markItemsAttempted({ userId: 'u1', sessionId: 's9', itemIds: [], note: '' });
    expect(db.monthlyActionItem.updateMany).toHaveBeenCalledTimes(1);
  });
});
