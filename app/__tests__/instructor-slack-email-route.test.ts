jest.mock('@/db', () => ({ prisma: { user: { findUnique: jest.fn(), update: jest.fn(), findUniqueOrThrow: jest.fn() } } }));
jest.mock('@/app/lib/instructor-auth', () => ({ getInstructorSession: jest.fn() }));
jest.mock('@/app/lib/deep-work/notifications', () => ({ matchSlackUser: jest.fn() }));

import { NextRequest } from 'next/server';
import { PUT } from '@/app/api/instructor/students/slack-email/route';
import { matchSlackUser } from '@/app/lib/deep-work/notifications';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { prisma } from '@/db';

const db = prisma as unknown as { user: Record<'findUnique' | 'update' | 'findUniqueOrThrow', jest.Mock> };
const mockSession = getInstructorSession as jest.Mock;
const put = (body: unknown) =>
  new NextRequest('http://localhost/api/instructor/students/slack-email', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockResolvedValue({ id: 'i1', role: 'ADMIN' });
  db.user.findUnique.mockResolvedValue({ id: 'user-1' });
  db.user.findUniqueOrThrow.mockResolvedValue({ email: 'gh@example.com', slackEmail: 'me@school.edu', slackUserId: null });
  (matchSlackUser as jest.Mock).mockResolvedValue(false);
});

describe('PUT /api/instructor/students/slack-email', () => {
  it("sets a student's Slack email and reports whether Slack found them", async () => {
    const res = await PUT(put({ userId: 'user-1', slackEmail: 'Me@School.edu' }));
    expect(res.status).toBe(200);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { slackEmail: 'me@school.edu', slackUserId: null } });
    expect((await res.json()).matched).toBe(false);
  });

  it('requires an instructor', async () => {
    mockSession.mockResolvedValue(null);
    expect((await PUT(put({ userId: 'user-1', slackEmail: 'a@b.co' }))).status).toBe(401);
  });

  it('refuses read-only instructors', async () => {
    mockSession.mockResolvedValue({ id: 'i2', role: 'READ_ONLY' });
    expect((await PUT(put({ userId: 'user-1', slackEmail: 'a@b.co' }))).status).toBe(403);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('checks the student exists and the email is valid', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await PUT(put({ userId: 'nope', slackEmail: 'a@b.co' }))).status).toBe(404);
    db.user.findUnique.mockResolvedValue({ id: 'user-1' });
    expect((await PUT(put({ userId: 'user-1', slackEmail: 'bad' }))).status).toBe(400);
    expect((await PUT(put({ slackEmail: 'a@b.co' }))).status).toBe(400);
  });
});
