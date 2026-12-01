jest.mock('@/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), update: jest.fn() },
    deepWorkSession: { findUnique: jest.fn() },
    deepWorkPod: { findUnique: jest.fn() },
  },
}));
jest.mock('@/app/lib/api-user-helper', () => ({ getUserIdForRequest: jest.fn() }));
jest.mock('@/app/lib/deep-work/pods', () => ({
  ensurePod: jest.fn(() => Promise.resolve()),
  podPayload: jest.fn(() => Promise.resolve({ state: 'paired' })),
}));

import { NextRequest } from 'next/server';
import { GET as getPod, POST as postPod } from '@/app/api/deep-work/sessions/[id]/pod/route';
import { POST as postToken } from '@/app/api/deep-work/sessions/[id]/token/route';
import { getUserIdForRequest } from '@/app/lib/api-user-helper';
import { ensurePod, podPayload } from '@/app/lib/deep-work/pods';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock; update: jest.Mock };
  deepWorkSession: { findUnique: jest.Mock };
  deepWorkPod: { findUnique: jest.Mock };
};

/** A JWT's payload, without checking the signature. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function jwtDecode(token: string): any {
  const payload = token.split('.')[1];
  return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

const BASE = 'http://localhost/api/deep-work/sessions';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const END = new Date(Date.now() + 60 * 60_000);

function sessionRow(overrides: Record<string, unknown> = {}) {
  return { id: 's1', userId: 'user-1', status: 'ACTIVE', scheduledEnd: END, livekitRoom: 'dw-s1', podId: null, ...overrides };
}

const ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV, LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'key', LIVEKIT_API_SECRET: 'secret-secret-secret-secret-123' };
  (getUserIdForRequest as jest.Mock).mockResolvedValue({ userId: 'user-1', error: null });
  db.user.findUnique.mockResolvedValue({ name: 'Sam Lee' });
});

afterAll(() => {
  process.env = ENV;
});

describe('GET /sessions/[id]/pod', () => {
  it('pairs if needed, then returns the pod', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    const res = await getPod(new NextRequest(`${BASE}/s1/pod`), params('s1'));
    expect(res.status).toBe(200);
    expect(ensurePod).toHaveBeenCalledWith('s1');
    expect(podPayload).toHaveBeenCalledWith('s1', 'user-1');
    expect(await res.json()).toEqual({ state: 'paired' });
  });

  it("refuses another student's session", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ userId: 'someone-else' }));
    const res = await getPod(new NextRequest(`${BASE}/s1/pod`), params('s1'));
    expect(res.status).toBe(404);
    expect(ensurePod).not.toHaveBeenCalled();
  });

  it('refuses the instructor ?userId= parameter', async () => {
    const res = await getPod(new NextRequest(`${BASE}/s1/pod?userId=user-1`), params('s1'));
    expect(res.status).toBe(403);
  });
});

describe('POST /sessions/[id]/pod', () => {
  it('records that the student saw the partner notice', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    const res = await postPod(
      new NextRequest(`${BASE}/s1/pod`, { method: 'POST', body: JSON.stringify({ noticeSeen: true }) }),
      params('s1')
    );
    expect(res.status).toBe(200);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { podNoticeSeenAt: expect.any(Date) } });
  });

  it('rejects anything else', async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    const res = await postPod(new NextRequest(`${BASE}/s1/pod`, { method: 'POST', body: '{}' }), params('s1'));
    expect(res.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });
});

describe('POST /sessions/[id]/token', () => {
  it("uses the session's own room before pairing", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow());
    const res = await postToken(new NextRequest(`${BASE}/s1/token`, { method: 'POST' }), params('s1'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.room).toBe('dw-s1');
    expect(jwtDecode(body.token).video).toMatchObject({ room: 'dw-s1', canPublishData: false });
  });

  it("uses the pod's room once paired", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ podId: 'p1' }));
    db.deepWorkPod.findUnique.mockResolvedValue({ livekitRoom: 'dwp-p1' });
    const res = await postToken(new NextRequest(`${BASE}/s1/token`, { method: 'POST' }), params('s1'));
    const body = await res.json();
    expect(body.room).toBe('dwp-p1');
    const grant = jwtDecode(body.token).video;
    expect(grant.room).toBe('dwp-p1');
    expect(grant.canPublishSources).toEqual(['screen_share', 'microphone']);
    expect(jwtDecode(body.token).sub).toBe('user-1');
  });

  it("goes back to the session's own room after an instructor removed them from the pod", async () => {
    db.deepWorkSession.findUnique.mockResolvedValue(sessionRow({ podId: 'p1', podRemovedAt: new Date() }));
    const res = await postToken(new NextRequest(`${BASE}/s1/token`, { method: 'POST' }), params('s1'));
    expect((await res.json()).room).toBe('dw-s1');
    expect(db.deepWorkPod.findUnique).not.toHaveBeenCalled();
  });
});
