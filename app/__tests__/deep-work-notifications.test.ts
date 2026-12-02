jest.mock('@/db', () => ({
  prisma: {
    deepWorkOverride: { findMany: jest.fn(() => Promise.resolve([])) },
    user: { findUnique: jest.fn(), update: jest.fn() },
    deepWorkSlackMessage: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  },
}));

import {
  appUrl,
  driftText,
  matchSlackUser,
  slackLookupEmail,
  onScreenShareStarted,
  onPlanSaved,
  onScreenShareStoppedEarly,
  onSessionJoined,
  onSummarySaved,
  preSessionText,
  shareReminderText,
  summaryText,
  syncPreSessionReminders,
  upcomingReminderOccurrences,
} from '../lib/deep-work/notifications';
import { prisma } from '@/db';

const db = prisma as unknown as {
  user: Record<'findUnique' | 'update', jest.Mock>;
  deepWorkSlackMessage: Record<'findUnique' | 'findMany' | 'create' | 'update' | 'delete', jest.Mock>;
  deepWorkOverride: { findMany: jest.Mock };
};

function fakeClient() {
  return {
    lookupUserIdByEmail: jest.fn().mockResolvedValue('U1'),
    openDm: jest.fn().mockResolvedValue('D1'),
    postMessage: jest.fn().mockResolvedValue(undefined),
    scheduleMessage: jest.fn().mockResolvedValue('Q1'),
    deleteScheduledMessage: jest.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findUnique.mockResolvedValue({ email: 'sam@example.com', slackUserId: null });
  db.deepWorkSlackMessage.findUnique.mockResolvedValue(null);
  db.deepWorkSlackMessage.findMany.mockResolvedValue([]);
  delete process.env.LIVEKIT_URL;
});

describe('upcomingReminderOccurrences', () => {
  // Tuesday 2026-11-24, 10:00 AM PST
  const now = new Date('2026-11-24T18:00:00Z');

  it('picks sessions in the next 36 hours whose reminder is still ahead', () => {
    const result = upcomingReminderOccurrences(['tue-14', 'wed-14', 'thu-18', 'mon-19'], now);
    expect(result.map((r) => [r.slotKey, r.postAt.toISOString()])).toEqual([
      ['tue-14', '2026-11-24T21:30:00.000Z'],
      ['wed-14', '2026-11-25T21:30:00.000Z'],
    ]);
  });

  it('skips a session starting in less than 30 minutes', () => {
    const justBefore = new Date('2026-11-24T21:45:00Z'); // 1:45 PM PST, Tue 2 PM slot
    expect(upcomingReminderOccurrences(['tue-14'], justBefore)).toEqual([]);
  });
});

describe('message text', () => {
  it('links to the app', () => {
    expect(appUrl({ NEXTAUTH_URL: 'https://app.example.com/' } as unknown as NodeJS.ProcessEnv)).toBe('https://app.example.com');
    expect(preSessionText('tue-14', new Date('2026-11-24T22:00:00Z'), 'https://x')).toMatch(
      /Tuesday 2-4 PM PT\) starts at 2:00\sPM, in 30 minutes.*https:\/\/x\/dashboard/
    );
    expect(preSessionText('tue-14', new Date('2026-11-24T22:00:00Z'), 'https://x')).toContain(
      "\nCan't make it? Skip or move this week's session before it starts: https://x/account#deep-work"
    );
    expect(shareReminderText('s1', 'https://x')).toContain('https://x/deep-work/s1');
    expect(driftText('You seem to have drifted.', 's1', 'https://x')).toContain('You seem to have drifted.');
    expect(summaryText('practice', 'Resume', 'Did 2 bullets')).toBe(
      'Nice work in Deep Work (Practice session).\nPlan: Resume\nSummary: Did 2 bullets'
    );
  });
});

describe('syncPreSessionReminders', () => {
  const now = new Date('2026-11-24T18:00:00Z');

  it('matches the student by email, then queues reminders', async () => {
    const client = fakeClient();
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(client.lookupUserIdByEmail).toHaveBeenCalledWith('sam@example.com');
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { slackUserId: 'U1' } });
    expect(client.scheduleMessage).toHaveBeenCalledWith('D1', expect.stringContaining('in 30 minutes'), new Date('2026-11-24T21:30:00Z'));
    expect(db.deepWorkSlackMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'PRE_SESSION', slackMessageId: 'Q1', slotKey: 'tue-14' });
  });

  it('cancels reminders for sessions the student no longer has', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findMany.mockResolvedValue([{ id: 'm1', slackChannel: 'D1', slackMessageId: 'Q0' }]);
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(db.deepWorkSlackMessage.findMany.mock.calls[0][0].where).toMatchObject({
      kind: { in: ['PRE_SESSION', 'NO_SHOW'] },
      occurrenceStart: { notIn: [new Date('2026-11-24T22:00:00Z')] },
    });
    expect(client.deleteScheduledMessage).toHaveBeenCalledWith('D1', 'Q0');
    expect(db.deepWorkSlackMessage.update.mock.calls[0][0].data.cancelledAt).toBeInstanceOf(Date);
  });

  it('queues the "you haven\'t joined" nudge 5 minutes after the start', async () => {
    const client = fakeClient();
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(client.scheduleMessage).toHaveBeenCalledTimes(2);
    expect(client.scheduleMessage).toHaveBeenLastCalledWith(
      'D1',
      expect.stringContaining("started 5 minutes ago and you haven't joined"),
      new Date('2026-11-24T22:05:00Z')
    );
    expect(db.deepWorkSlackMessage.create.mock.calls[1][0].data).toMatchObject({ kind: 'NO_SHOW', slotKey: 'tue-14' });
  });

  it('sends no reminder for a skipped week and keeps no old reminder for it', async () => {
    const client = fakeClient();
    const skip = { originalSlotKey: 'tue-14', originalStart: new Date('2026-11-24T22:00:00Z'), newSlotKey: null, newStart: null };
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never, [skip]);
    expect(client.scheduleMessage).not.toHaveBeenCalled();
    expect(db.deepWorkSlackMessage.findMany.mock.calls[0][0].where.occurrenceStart).toEqual({ notIn: [] });
  });

  it('reminds a moved week at its new time, loading the move itself', async () => {
    const client = fakeClient();
    db.deepWorkOverride.findMany.mockResolvedValueOnce([
      {
        originalSlotKey: 'tue-14',
        originalStart: new Date('2026-11-24T22:00:00Z'),
        newSlotKey: 'wed-14',
        newStart: new Date('2026-11-25T22:00:00Z'),
      },
    ]);
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(client.scheduleMessage).toHaveBeenCalledWith('D1', expect.stringContaining('Wednesday 2-4 PM'), new Date('2026-11-25T21:30:00Z'));
    expect(db.deepWorkSlackMessage.create.mock.calls[0][0].data).toMatchObject({
      kind: 'PRE_SESSION',
      slotKey: 'wed-14',
      occurrenceStart: new Date('2026-11-25T22:00:00Z'),
    });
  });

  it('queues a reminder again after a skip is undone', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findUnique.mockResolvedValue({ id: 'm1', cancelledAt: new Date() });
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(db.deepWorkSlackMessage.delete).toHaveBeenCalledTimes(2);
    expect(client.scheduleMessage).toHaveBeenCalledTimes(2);
  });

  it('does not queue a reminder twice', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findUnique.mockResolvedValue({ id: 'm1' });
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(client.scheduleMessage).not.toHaveBeenCalled();
  });

  it('skips students who are not in the Slack workspace', async () => {
    const client = fakeClient();
    client.lookupUserIdByEmail.mockResolvedValue(null);
    await syncPreSessionReminders('user-1', ['tue-14'], now, client as never);
    expect(client.scheduleMessage).not.toHaveBeenCalled();
  });

  it('never throws when Slack fails', async () => {
    const client = fakeClient();
    client.openDm.mockRejectedValue(new Error('slack down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(syncPreSessionReminders('user-1', ['tue-14'], now, client as never)).resolves.toBeUndefined();
  });
});

describe('session messages', () => {
  const session = {
    id: 's1',
    userId: 'user-1',
    slotKey: 'thu-18',
    scheduledStart: new Date('2026-11-27T02:00:00Z'),
    scheduledEnd: new Date('2026-11-27T04:00:00Z'),
    startedAt: new Date('2026-11-27T01:55:00Z'),
  };

  it('on join, queues only the summary nudge 5 minutes after the end (the share reminder waits for the plan)', async () => {
    process.env.LIVEKIT_URL = 'wss://x';
    process.env.LIVEKIT_API_KEY = 'k';
    process.env.LIVEKIT_API_SECRET = 's';
    const client = fakeClient();
    db.user.findUnique.mockResolvedValue({ email: 'sam@example.com', slackUserId: 'U1' });
    await onSessionJoined(session, client as never);
    expect(client.scheduleMessage.mock.calls.map((c) => [c[1].slice(0, 20), (c[2] as Date).toISOString()])).toEqual([
      ['Your Deep Work sessi', '2026-11-27T04:05:00.000Z'],
    ]);
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
  });

  it('cancels the "you haven\'t joined" nudge when they join', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findMany.mockResolvedValueOnce([{ id: 'n1', slackChannel: 'D1', slackMessageId: 'QN' }]);
    await onSessionJoined(session, client as never);
    expect(db.deepWorkSlackMessage.findMany.mock.calls[0][0].where).toMatchObject({
      userId: 'user-1',
      kind: 'NO_SHOW',
      occurrenceStart: session.scheduledStart,
    });
    expect(client.deleteScheduledMessage).toHaveBeenCalledWith('D1', 'QN');
  });

  it('nudges 2 minutes after an early stop', async () => {
    const client = fakeClient();
    db.user.findUnique.mockResolvedValue({ email: 'sam@example.com', slackUserId: 'U1' });
    await onScreenShareStoppedEarly(session, new Date('2026-11-27T02:20:00Z'), client as never);
    expect(client.scheduleMessage.mock.calls.map((c) => [c[1].slice(0, 30), (c[2] as Date).toISOString()])).toEqual([
      ['You stopped sharing your scree', '2026-11-27T02:22:00.000Z'],
    ]);
    expect(db.deepWorkSlackMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'SHARE_STOPPED', sessionId: 's1' });
  });

  describe('onPlanSaved', () => {
    const planned = {
      ...session,
      planSavedAt: new Date('2026-11-27T02:12:00Z'),
      screenShareStartedAt: null,
      nextScreenCheckAt: null,
    };

    it('queues the share reminder 5 minutes after the plan is saved', async () => {
      process.env.LIVEKIT_URL = 'wss://x';
      process.env.LIVEKIT_API_KEY = 'k';
      process.env.LIVEKIT_API_SECRET = 's';
      const client = fakeClient();
      db.user.findUnique.mockResolvedValue({ email: 'sam@example.com', slackUserId: 'U1' });
      await onPlanSaved(planned, client as never);
      expect(client.scheduleMessage.mock.calls.map((c) => [c[1].slice(0, 25), (c[2] as Date).toISOString()])).toEqual([
        ['Your Deep Work plan is se', '2026-11-27T02:17:00.000Z'],
      ]);
      expect(db.deepWorkSlackMessage.create.mock.calls[0][0].data).toMatchObject({ kind: 'SHARE_REMINDER', sessionId: 's1' });

      client.scheduleMessage.mockClear();
      await onPlanSaved({ ...planned, screenShareStartedAt: new Date('2026-11-27T02:05:00Z') }, client as never);
      expect(client.scheduleMessage).not.toHaveBeenCalled();
      delete process.env.LIVEKIT_API_KEY;
      delete process.env.LIVEKIT_API_SECRET;
    });

    it('skips the share reminder when screen sharing is not set up', async () => {
      const client = fakeClient();
      await onPlanSaved(planned, client as never);
      expect(client.scheduleMessage).not.toHaveBeenCalled();
    });
  });

  it('cancels the share reminder once sharing starts', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findMany.mockResolvedValue([{ id: 'm1', slackChannel: 'D1', slackMessageId: 'Q1' }]);
    await onScreenShareStarted('s1', client as never);
    expect(db.deepWorkSlackMessage.findMany.mock.calls[0][0].where).toMatchObject({ sessionId: 's1', kind: { in: ['SHARE_REMINDER', 'SHARE_STOPPED'] } });
    expect(client.deleteScheduledMessage).toHaveBeenCalledWith('D1', 'Q1');
  });

  it('cancels the summary nudge and DMs the summary', async () => {
    const client = fakeClient();
    db.deepWorkSlackMessage.findMany.mockResolvedValue([{ id: 'm2', slackChannel: 'D1', slackMessageId: 'Q2' }]);
    await onSummarySaved({ id: 's1', userId: 'user-1', slotKey: 'thu-18', plan: 'Resume' }, 'Did it', client as never);
    expect(client.deleteScheduledMessage).toHaveBeenCalledWith('D1', 'Q2');
    expect(client.postMessage).toHaveBeenCalledWith('D1', expect.stringContaining('Summary: Did it'));
  });
});

describe('Slack email override', () => {
  it('prefers the Slack email over the sign-in email', () => {
    expect(slackLookupEmail({ email: 'gh@example.com', slackEmail: 'me@school.edu' })).toBe('me@school.edu');
    expect(slackLookupEmail({ email: 'gh@example.com', slackEmail: null })).toBe('gh@example.com');
    expect(slackLookupEmail({ email: null, slackEmail: '  ' })).toBeNull();
  });

  it('looks the student up with their Slack email when messaging', async () => {
    const client = fakeClient();
    db.user.findUnique.mockResolvedValue({ email: 'gh@example.com', slackEmail: 'me@school.edu', slackUserId: null });
    await syncPreSessionReminders('user-1', ['tue-14'], new Date('2026-11-24T18:00:00Z'), client as never);
    expect(client.lookupUserIdByEmail).toHaveBeenCalledWith('me@school.edu');
  });

  it('matchSlackUser saves the match, or clears it when not found', async () => {
    const client = fakeClient();
    db.user.findUnique.mockResolvedValue({ email: 'gh@example.com', slackEmail: 'me@school.edu' });
    expect(await matchSlackUser('user-1', client as never)).toBe(true);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { slackUserId: 'U1' } });
    client.lookupUserIdByEmail.mockResolvedValue(null);
    expect(await matchSlackUser('user-1', client as never)).toBe(false);
    expect(db.user.update).toHaveBeenLastCalledWith({ where: { id: 'user-1' }, data: { slackUserId: null } });
  });

  it('matchSlackUser returns null when Slack is off', async () => {
    expect(await matchSlackUser('user-1', null)).toBeNull();
  });
});
