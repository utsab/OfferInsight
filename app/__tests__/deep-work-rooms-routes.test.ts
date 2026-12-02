jest.mock('@/db', () => ({ prisma: { deepWorkPod: { findUnique: jest.fn() } } }));
jest.mock('@/app/lib/deep-work/pod-chat', () => ({
  ...jest.requireActual('@/app/lib/deep-work/pod-chat'),
  postInstructorPodMessage: jest.fn(() => Promise.resolve({ id: 'm1', content: 'hi' })),
}));
jest.mock('@/app/lib/instructor-auth', () => ({ getInstructorSession: jest.fn() }));
jest.mock('@/app/lib/deep-work/rooms', () => ({
  listLivePods: jest.fn(() => Promise.resolve([{ id: 'p1' }])),
  listRecentReports: jest.fn(() => Promise.resolve([{ id: 'r1' }])),
  podLog: jest.fn(() => Promise.resolve({ id: 'p1', messages: [] })),
  muteMember: jest.fn(() => Promise.resolve('muted')),
  removeMember: jest.fn(() => Promise.resolve(true)),
}));

import { GET as getRooms } from '@/app/api/instructor/deep-work/rooms/route';
import { GET as getLog } from '@/app/api/instructor/deep-work/pods/[podId]/route';
import { POST as postInstructorMessage } from '@/app/api/instructor/deep-work/pods/[podId]/messages/route';
import { POST as observe } from '@/app/api/instructor/deep-work/pods/[podId]/observe/route';
import { POST as actOnMember } from '@/app/api/instructor/deep-work/pods/[podId]/members/[userId]/route';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { muteMember, podLog, removeMember } from '@/app/lib/deep-work/rooms';
import { postInstructorPodMessage } from '@/app/lib/deep-work/pod-chat';
import { prisma } from '@/db';

const db = prisma as unknown as { deepWorkPod: { findUnique: jest.Mock } };
const ADMIN: { id: string; username: string; role: string; displayName: string | null } = {
  id: 'i1',
  username: 'teacher',
  role: 'ADMIN',
  displayName: 'Utsab',
};
const VIEWER = { id: 'i2', username: 'viewer', role: 'READ_ONLY', displayName: null };
const ENV = { ...process.env };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function jwtDecode(token: string): any {
  const payload = token.split('.')[1];
  return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

const podParams = (podId: string) => ({ params: Promise.resolve({ podId }) });
const memberCall = (action: unknown, role = ADMIN) => {
  (getInstructorSession as jest.Mock).mockResolvedValue(role);
  return actOnMember(
    new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ action }) }),
    { params: Promise.resolve({ podId: 'p1', userId: 'u1' }) }
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV, LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' };
  (getInstructorSession as jest.Mock).mockResolvedValue(ADMIN);
});

afterAll(() => {
  process.env = ENV;
});

describe('GET /api/instructor/deep-work/rooms', () => {
  it('returns live pods and reports', async () => {
    const res = await getRooms();
    expect(await res.json()).toEqual({ livekit: true, canModerate: true, pods: [{ id: 'p1' }], reports: [{ id: 'r1' }] });
  });

  it('tells read-only instructors they can watch but not moderate', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue(VIEWER);
    expect((await (await getRooms()).json()).canModerate).toBe(false);
  });

  it('needs an instructor', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue(null);
    expect((await getRooms()).status).toBe(401);
  });
});

describe('GET /api/instructor/deep-work/pods/[podId]', () => {
  it('returns the chat log', async () => {
    const res = await getLog(new Request('http://localhost/x'), podParams('p1'));
    expect(await res.json()).toEqual({ id: 'p1', messages: [], canModerate: true });
  });

  it('404s for an unknown pod', async () => {
    (podLog as jest.Mock).mockResolvedValueOnce(null);
    expect((await getLog(new Request('http://localhost/x'), podParams('nope'))).status).toBe(404);
  });
});

describe('POST /api/instructor/deep-work/pods/[podId]/observe', () => {
  it('gives a watch token: visible instructor identity, mic only, no data', async () => {
    db.deepWorkPod.findUnique.mockResolvedValue({ livekitRoom: 'dwp-p1' });
    const res = await observe(new Request('http://localhost/x', { method: 'POST' }), podParams('p1'));
    const body = await res.json();
    expect(body.room).toBe('dwp-p1');
    const claims = jwtDecode(body.token);
    expect(claims.sub).toBe('instructor-i1');
    expect(claims.name).toBe('Instructor (Utsab)');
    expect(claims.video).toMatchObject({ room: 'dwp-p1', canSubscribe: true, canPublishData: false, canPublishSources: ['microphone'] });
  });

  it('lets read-only instructors watch too', async () => {
    (getInstructorSession as jest.Mock).mockResolvedValue(VIEWER);
    db.deepWorkPod.findUnique.mockResolvedValue({ livekitRoom: 'dwp-p1' });
    const res = await observe(new Request('http://localhost/x', { method: 'POST' }), podParams('p1'));
    expect(jwtDecode((await res.json()).token).name).toBe('Instructor');
  });

  it('needs LiveKit and a real pod', async () => {
    db.deepWorkPod.findUnique.mockResolvedValue(null);
    expect((await observe(new Request('http://localhost/x', { method: 'POST' }), podParams('nope'))).status).toBe(404);
    delete process.env.LIVEKIT_URL;
    expect((await observe(new Request('http://localhost/x', { method: 'POST' }), podParams('p1'))).status).toBe(503);
  });
});

describe('POST /api/instructor/deep-work/pods/[podId]/messages', () => {
  const send = (content: unknown) =>
    postInstructorMessage(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ content }) }), podParams('p1'));

  it('sends a message as the instructor', async () => {
    db.deepWorkPod.findUnique.mockResolvedValue({ id: 'p1', livekitRoom: 'dwp-p1' });
    const res = await send('  How is it going? ');
    expect(res.status).toBe(200);
    expect(postInstructorPodMessage).toHaveBeenCalledWith({
      podId: 'p1',
      room: 'dwp-p1',
      instructorId: 'i1',
      name: 'Instructor (Utsab)',
      content: 'How is it going?',
    });
  });

  it('refuses an empty message, an unknown pod, or no instructor', async () => {
    expect((await send(' ')).status).toBe(400);
    db.deepWorkPod.findUnique.mockResolvedValue(null);
    expect((await send('hi')).status).toBe(404);
    (getInstructorSession as jest.Mock).mockResolvedValue(null);
    expect((await send('hi')).status).toBe(401);
    expect(postInstructorPodMessage).not.toHaveBeenCalled();
  });
});

describe('POST /api/instructor/deep-work/pods/[podId]/members/[userId]', () => {
  it('mutes and removes', async () => {
    expect((await memberCall('mute')).status).toBe(200);
    expect(muteMember).toHaveBeenCalledWith('p1', 'u1');
    expect((await memberCall('remove')).status).toBe(200);
    expect(removeMember).toHaveBeenCalledWith('p1', 'u1', 'teacher');
  });

  it('explains why a mute did nothing', async () => {
    (muteMember as jest.Mock).mockResolvedValueOnce('mic_off');
    const res = await memberCall('mute');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Their mic is already off.');
  });

  it('refuses read-only instructors and unknown actions', async () => {
    expect((await memberCall('remove', VIEWER)).status).toBe(403);
    expect((await memberCall('kick')).status).toBe(400);
    expect(removeMember).not.toHaveBeenCalled();
  });
});
