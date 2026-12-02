const sendData = jest.fn(() => Promise.resolve());
jest.mock('livekit-server-sdk', () => {
  const actual = jest.requireActual('livekit-server-sdk');
  return { ...actual, RoomServiceClient: jest.fn(() => ({ sendData })) };
});
jest.mock('@/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    deepWorkPodMessage: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    deepWorkReport: { create: jest.fn(), update: jest.fn() },
  },
}));
const slack = { postMessage: jest.fn(() => Promise.resolve()), openDm: jest.fn(() => Promise.resolve('D123')) };
jest.mock('@/app/lib/deep-work/slack', () => ({ slackClient: jest.fn(() => slack) }));

import { RoomServiceClient } from 'livekit-server-sdk';
import {
  listPodMessages,
  livekitApiHost,
  postInstructorPodMessage,
  postPodMessage,
  removePodMessage,
  reportAlertText,
  savePodReport,
  toPodMessageView,
  validatePodMessage,
} from '@/app/lib/deep-work/pod-chat';
import { markPodMessageRemoved, mergePodMessage, type PodChatMessageView } from '@/app/lib/deep-work/pod-chat-shared';
import { slackClient } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock; findMany: jest.Mock };
  deepWorkPodMessage: Record<'create' | 'findMany' | 'findUnique' | 'update', jest.Mock>;
  deepWorkReport: Record<'create' | 'update', jest.Mock>;
};

const ENV = { ...process.env };
const T = new Date('2026-12-02T03:15:00Z');

function row(overrides: Record<string, unknown> = {}) {
  return { id: 'm1', userId: 'user-2', content: 'hi', createdAt: T, deletedAt: null, ...overrides };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ENV, LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' };
  delete process.env.DEEP_WORK_REPORTS_SLACK_CHANNEL;
  (slackClient as jest.Mock).mockReturnValue(slack);
  db.user.findMany.mockResolvedValue([
    { id: 'user-1', name: 'Sam Lee' },
    { id: 'user-2', name: 'Maya Chen' },
  ]);
});

afterAll(() => {
  process.env = ENV;
});

describe('validatePodMessage', () => {
  it('trims, and refuses empty or over-long messages', () => {
    expect(validatePodMessage('  hey  ')).toEqual({ content: 'hey' });
    expect(validatePodMessage('   ')).toEqual({ error: 'Message is empty.' });
    expect(validatePodMessage(42)).toEqual({ error: 'Message is empty.' });
    expect('error' in validatePodMessage('x'.repeat(1001))).toBe(true);
    expect(validatePodMessage('x'.repeat(1000))).toEqual({ content: 'x'.repeat(1000) });
  });
});

describe('toPodMessageView', () => {
  it('shows the first name and hides removed text', () => {
    expect(toPodMessageView(row(), 'Maya Chen')).toEqual({
      id: 'm1',
      authorIdentity: 'user-2',
      authorName: 'Maya',
      content: 'hi',
      removed: false,
      createdAt: T.toISOString(),
    });
    expect(toPodMessageView(row({ deletedAt: T }), null)).toMatchObject({ authorName: 'Partner', content: null, removed: true });
  });
});

describe('merge helpers', () => {
  const msg = (id: string, at: string): PodChatMessageView => ({
    id,
    authorIdentity: 'u',
    authorName: 'U',
    content: id,
    removed: false,
    createdAt: at,
  });
  it('adds a message once, in time order', () => {
    const list = [msg('a', '2026-12-02T03:00:00Z'), msg('c', '2026-12-02T03:02:00Z')];
    const merged = mergePodMessage(list, msg('b', '2026-12-02T03:01:00Z'));
    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(mergePodMessage(merged, msg('b', '2026-12-02T03:01:00Z'))).toBe(merged);
  });
  it('marks a message removed', () => {
    expect(markPodMessageRemoved([msg('a', '2026-12-02T03:00:00Z')], 'a')[0]).toMatchObject({ removed: true, content: null });
  });
});

describe('livekitApiHost', () => {
  it('turns the wss URL into the https API host', () => {
    expect(livekitApiHost('wss://x.livekit.cloud')).toBe('https://x.livekit.cloud');
    expect(livekitApiHost('ws://localhost:7880')).toBe('http://localhost:7880');
  });
});

describe('listPodMessages', () => {
  it('returns the newest messages oldest first', async () => {
    db.deepWorkPodMessage.findMany.mockResolvedValue([row({ id: 'm2', userId: 'user-1' }), row({ id: 'm1' })]);
    const list = await listPodMessages('p1');
    expect(db.deepWorkPodMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { podId: 'p1' }, orderBy: { createdAt: 'desc' }, take: 200 })
    );
    expect(list.map((m) => [m.id, m.authorName])).toEqual([
      ['m1', 'Maya'],
      ['m2', 'Sam'],
    ]);
  });
});

describe('postPodMessage', () => {
  it('saves the message and pushes it into the pod room', async () => {
    db.deepWorkPodMessage.create.mockResolvedValue(row({ userId: 'user-1', content: 'hello' }));
    db.user.findUnique.mockResolvedValue({ name: 'Sam Lee' });
    const message = await postPodMessage({ podId: 'p1', room: 'dwp-p1', sessionId: 's1', userId: 'user-1', content: 'hello' });
    expect(db.deepWorkPodMessage.create).toHaveBeenCalledWith({
      data: { podId: 'p1', sessionId: 's1', userId: 'user-1', content: 'hello' },
    });
    expect(message).toMatchObject({ authorIdentity: 'user-1', authorName: 'Sam', content: 'hello' });
    expect(RoomServiceClient).toHaveBeenCalledWith('https://x.livekit.cloud', 'k', 's');
    const [room, data, , options] = sendData.mock.calls[0] as unknown as [string, Uint8Array, unknown, { topic: string }];
    expect(room).toBe('dwp-p1');
    expect(options).toEqual({ topic: 'pod-chat' });
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({ type: 'message', podId: 'p1', message });
  });

  it('still saves the message when the LiveKit push fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    db.deepWorkPodMessage.create.mockResolvedValue(row());
    db.user.findUnique.mockResolvedValue({ name: 'Maya' });
    sendData.mockRejectedValueOnce(new Error('down') as never);
    await expect(postPodMessage({ podId: 'p1', room: 'dwp-p1', sessionId: 's1', userId: 'user-2', content: 'hi' })).resolves.toMatchObject({
      id: 'm1',
    });
  });
});

describe('postInstructorPodMessage', () => {
  it('saves it under the instructor identity and name, and pushes it to the pod', async () => {
    db.deepWorkPodMessage.create.mockResolvedValue(
      row({ id: 'm5', userId: 'instructor-i1', authorName: 'Instructor (Utsab)', content: 'How is it going?' })
    );
    const message = await postInstructorPodMessage({
      podId: 'p1',
      room: 'dwp-p1',
      instructorId: 'i1',
      name: 'Instructor (Utsab)',
      content: 'How is it going?',
    });
    expect(db.deepWorkPodMessage.create).toHaveBeenCalledWith({
      data: { podId: 'p1', userId: 'instructor-i1', authorName: 'Instructor (Utsab)', content: 'How is it going?' },
    });
    expect(message).toMatchObject({ authorIdentity: 'instructor-i1', authorName: 'Instructor (Utsab)', content: 'How is it going?' });
    const data = (sendData.mock.calls[0] as unknown as [string, Uint8Array])[1];
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({ type: 'message', podId: 'p1', message });
  });
});

describe('removePodMessage', () => {
  it('soft-deletes and tells the room', async () => {
    db.deepWorkPodMessage.findUnique.mockResolvedValue({ id: 'm1', podId: 'p1', deletedAt: null, pod: { livekitRoom: 'dwp-p1' } });
    expect(await removePodMessage('m1', 'teacher')).toBe(true);
    expect(db.deepWorkPodMessage.update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { deletedAt: expect.any(Date), deletedBy: 'teacher' },
    });
    const data = (sendData.mock.calls[0] as unknown as [string, Uint8Array])[1];
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({ type: 'removed', podId: 'p1', messageId: 'm1' });
  });

  it('says so when the message does not exist', async () => {
    db.deepWorkPodMessage.findUnique.mockResolvedValue(null);
    expect(await removePodMessage('nope', 'teacher')).toBe(false);
  });
});

describe('reports', () => {
  const params = {
    podId: 'p1',
    reporterUserId: 'user-1',
    reportedUserId: 'user-2',
    messageId: 'm1',
    messageText: 'rude thing',
    reason: 'Not OK',
    slotLabel: 'Tuesday 2-4 PM',
  };

  beforeEach(() => {
    db.deepWorkReport.create.mockResolvedValue({ id: 'r1' });
  });

  it('writes the alert text', () => {
    expect(
      reportAlertText({ reporterName: 'Sam Lee', reportedName: 'Maya Chen', slotLabel: 'Tuesday 2-4 PM', message: 'rude', reason: 'Not OK' })
    ).toBe(
      ':triangular_flag_on_post: Deep Work report: Sam Lee reported Maya Chen (Tuesday 2-4 PM).\nReported message: "rude"\nReason: Not OK\nReview it in the instructor dashboard.'
    );
  });

  it('saves the report without Slack when no channel is set', async () => {
    expect(await savePodReport(params)).toEqual({ id: 'r1', slackSent: false });
    expect(db.deepWorkReport.create).toHaveBeenCalledWith({
      data: { podId: 'p1', reporterUserId: 'user-1', reportedUserId: 'user-2', messageId: 'm1', reason: 'Not OK' },
    });
    expect(slack.postMessage).not.toHaveBeenCalled();
  });

  it('posts to the reports channel and records it', async () => {
    process.env.DEEP_WORK_REPORTS_SLACK_CHANNEL = 'C0REPORTS';
    expect(await savePodReport(params)).toEqual({ id: 'r1', slackSent: true });
    expect(slack.openDm).not.toHaveBeenCalled();
    expect(slack.postMessage).toHaveBeenCalledWith('C0REPORTS', expect.stringContaining('Sam Lee reported Maya Chen'));
    expect(db.deepWorkReport.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { slackSentAt: expect.any(Date) } });
  });

  it('DMs an instructor when the setting is a member id', async () => {
    process.env.DEEP_WORK_REPORTS_SLACK_CHANNEL = 'U0TEACHER';
    await savePodReport(params);
    expect(slack.openDm).toHaveBeenCalledWith('U0TEACHER');
    expect(slack.postMessage).toHaveBeenCalledWith('D123', expect.any(String));
  });

  it('keeps the report when Slack fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    process.env.DEEP_WORK_REPORTS_SLACK_CHANNEL = 'C0REPORTS';
    slack.postMessage.mockRejectedValueOnce(new Error('slack down') as never);
    expect(await savePodReport(params)).toEqual({ id: 'r1', slackSent: false });
    expect(db.deepWorkReport.update).not.toHaveBeenCalled();
  });
});
