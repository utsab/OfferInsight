jest.mock('@/db', () => ({ prisma: { user: { update: jest.fn(), findUniqueOrThrow: jest.fn() } } }));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/deep-work/notifications', () => ({ matchSlackUser: jest.fn() }));

import { NextRequest } from 'next/server';
import { PUT } from '@/app/api/deep-work/slack/route';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { matchSlackUser } from '@/app/lib/deep-work/notifications';
import { prisma } from '@/db';

const db = prisma as unknown as { user: Record<'update' | 'findUniqueOrThrow', jest.Mock> };
const put = (body: unknown, query = '') =>
  new NextRequest(`http://localhost/api/deep-work/slack${query}`, { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  jest.clearAllMocks();
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.user.findUniqueOrThrow.mockResolvedValue({ email: 'gh@example.com', slackEmail: 'me@school.edu', slackUserId: 'U1' });
  (matchSlackUser as jest.Mock).mockResolvedValue(true);
});

describe('PUT /api/deep-work/slack', () => {
  it('saves a normalized Slack email, resets the old match, and reports the new one', async () => {
    const res = await PUT(put({ slackEmail: '  Me@School.edu ' }));
    expect(res.status).toBe(200);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { slackEmail: 'me@school.edu', slackUserId: null } });
    expect((await res.json()).matched).toBe(true);
  });

  it('clears the override with an empty string', async () => {
    await PUT(put({ slackEmail: '' }));
    expect(db.user.update.mock.calls[0][0].data.slackEmail).toBeNull();
  });

  it('rejects something that is not an email', async () => {
    expect((await PUT(put({ slackEmail: 'not-an-email' }))).status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('only lets students change their own', async () => {
    expect((await PUT(put({ slackEmail: 'a@b.co' }, '?userId=user-2'))).status).toBe(403);
  });
});
