jest.mock('@/db', () => ({
  prisma: {
    deepWorkSession: { findUnique: jest.fn(), findFirst: jest.fn() },
    deepWorkPod: { findUnique: jest.fn() },
    deepWorkPodMessage: { findUnique: jest.fn() },
  },
}));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/instructor-auth', () => ({ getInstructorSession: jest.fn() }));
jest.mock('@/app/lib/deep-work/pod-chat', () => ({
  ...jest.requireActual('@/app/lib/deep-work/pod-chat'),
  listPodMessages: jest.fn(() => Promise.resolve([{ id: 'm1' }])),
  postPodMessage: jest.fn(() => Promise.resolve({ id: 'm2', content: 'hello' })),
  savePodReport: jest.fn(() => Promise.resolve({ id: 'r1', slackSent: true })),
  removePodMessage: jest.fn(() => Promise.resolve(true)),
}));

import { NextRequest } from 'next/server';
import { GET as getMessages, POST as postMessage } from '@/app/api/deep-work/sessions/[id]/pod/messages/route';
import { POST as postReport } from '@/app/api/deep-work/sessions/[id]/pod/report/route';
import { DELETE as deleteMessage } from '@/app/api/instructor/pod-messages/[messageId]/route';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { listPodMessages, postPodMessage, removePodMessage, savePodReport } from '@/app/lib/deep-work/pod-chat';
import { prisma } from '@/db';

const db = prisma as unknown as {
  deepWorkSession: { findUnique: jest.Mock; findFirst: jest.Mock };
  deepWorkPod: { findUnique: jest.Mock };
  deepWorkPodMessage: { findUnique: jest.Mock };
};

const BASE = 'http://localhost/api/deep-work/sessions';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (url: string, body: unknown) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body) });

function sessionRow(overrides: Record<string, unknown> = {}) {
  return { id: 's1', userId: 'user-1', slotKey: 'tue-14', status: 'ACTIVE', podId: 'p1', ...overrides };
}

beforeEach(() => {
  jest.clearAllMocks();
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
  db.deepWorkPod.findUnique.mockResolvedValue({ id: 'p1', livekitRoom: 'dwp-p1' });
});

describe('pod chat messages', () => {
  it('lists the pod chat', async () => {
    const res = await getMessages(new NextRequest(`${BASE}/s1/pod/messages`), params('s1'));
    expect(await res.json()).toEqual({ messages: [{ id: 'm1' }] });
    expect(listPodMessages).toHaveBeenCalledWith('p1');
  });

  it('is empty before pairing', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ podId: null }));
    const res = await getMessages(new NextRequest(`${BASE}/s1/pod/messages`), params('s1'));
    expect(await res.json()).toEqual({ messages: [] });
  });

  it("refuses another student's session", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ userId: 'someone-else' }));
    expect((await getMessages(new NextRequest(`${BASE}/s1/pod/messages`), params('s1'))).status).toBe(404);
  });

  it('sends a message, even without screen sharing', async () => {
    const res = await postMessage(post(`${BASE}/s1/pod/messages`, { content: '  hello ' }), params('s1'));
    expect(res.status).toBe(200);
    expect(postPodMessage).toHaveBeenCalledWith({ podId: 'p1', room: 'dwp-p1', sessionId: 's1', userId: 'user-1', content: 'hello' });
  });

  it('refuses an empty message', async () => {
    const res = await postMessage(post(`${BASE}/s1/pod/messages`, { content: ' ' }), params('s1'));
    expect(res.status).toBe(400);
    expect(postPodMessage).not.toHaveBeenCalled();
  });

  it('refuses before pairing and after the session ends', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ podId: null }));
    expect((await postMessage(post(`${BASE}/s1/pod/messages`, { content: 'hi' }), params('s1'))).status).toBe(409);
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ status: 'COMPLETED' }));
    expect((await postMessage(post(`${BASE}/s1/pod/messages`, { content: 'hi' }), params('s1'))).status).toBe(409);
    expect(postPodMessage).not.toHaveBeenCalled();
  });
});

describe('reports', () => {
  beforeEach(() => {
    db.deepWorkSession.findFirst.mockResolvedValue({ id: 's2' });
  });

  it('reports a partner', async () => {
    const res = await postReport(post(`${BASE}/s1/pod/report`, { reportedIdentity: 'user-2', reason: ' Rude ' }), params('s1'));
    expect(res.status).toBe(200);
    expect(db.deepWorkSession.findFirst).toHaveBeenCalledWith({ where: { podId: 'p1', userId: 'user-2' }, select: { id: true } });
    expect(savePodReport).toHaveBeenCalledWith({
      podId: 'p1',
      reporterUserId: 'user-1',
      reportedUserId: 'user-2',
      messageId: null,
      messageText: null,
      reason: 'Rude',
      slotLabel: expect.any(String),
    });
  });

  it("reports a partner's message", async () => {
    db.deepWorkPodMessage.findUnique.mockResolvedValue({ podId: 'p1', userId: 'user-2', content: 'rude thing' });
    await postReport(post(`${BASE}/s1/pod/report`, { reportedIdentity: 'user-2', messageId: 'm9' }), params('s1'));
    expect(savePodReport).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm9', messageText: 'rude thing', reason: null }));
  });

  it("refuses someone outside the pod, yourself, or a message that isn't theirs", async () => {
    db.deepWorkSession.findFirst.mockResolvedValue(null);
    expect((await postReport(post(`${BASE}/s1/pod/report`, { reportedIdentity: 'stranger' }), params('s1'))).status).toBe(400);
    expect((await postReport(post(`${BASE}/s1/pod/report`, { reportedIdentity: 'user-1' }), params('s1'))).status).toBe(400);
    db.deepWorkSession.findFirst.mockResolvedValue({ id: 's2' });
    db.deepWorkPodMessage.findUnique.mockResolvedValue({ podId: 'p1', userId: 'user-1', content: 'mine' });
    expect(
      (await postReport(post(`${BASE}/s1/pod/report`, { reportedIdentity: 'user-2', messageId: 'm1' }), params('s1'))).status
    ).toBe(400);
    expect(savePodReport).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/instructor/pod-messages/[messageId]', () => {
  const del = (id: string) =>
    deleteMessage(new Request(`http://localhost/api/instructor/pod-messages/${id}`, { method: 'DELETE' }), {
      params: Promise.resolve({ messageId: id }),
    });

  it('lets an instructor remove a message', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue({ id: 'i1', username: 'teacher', role: 'ADMIN' });
    expect((await del('m1')).status).toBe(200);
    expect(removePodMessage).toHaveBeenCalledWith('m1', 'teacher');
  });

  it('refuses read-only instructors and everyone else', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue({ id: 'i2', username: 'viewer', role: 'READ_ONLY' });
    expect((await del('m1')).status).toBe(403);
    (getInstructorSession as jest.Mock).mockResolvedValue(null);
    expect((await del('m1')).status).toBe(401);
    expect(removePodMessage).not.toHaveBeenCalled();
  });

  it('404s for an unknown message', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue({ id: 'i1', username: 'teacher', role: 'ADMIN' });
    (removePodMessage as jest.Mock).mockResolvedValueOnce(false);
    expect((await del('nope')).status).toBe(404);
  });
});
