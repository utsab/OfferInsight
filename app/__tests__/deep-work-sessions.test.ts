import {
  firstName,
  openingMessage,
  screenShareRequired,
  sessionPhase,
  sessionSteps,
  shareReminderDelayMs,
  sessionSlotLabel,
  wrapUpStartsAt,
  toSessionView,
  validateStudentMessage,
  wrapUpMessage,
} from '../lib/deep-work/sessions';
import { canJoinNow, joinableDeepWorkSession, nextDeepWorkSession, practiceModeEnabled } from '../lib/deep-work/slots';

describe('sessionPhase', () => {
  it.each([
    [{ status: 'ACTIVE', plan: null }, 'planning'],
    [{ status: 'ACTIVE', plan: 'Send 5 applications' }, 'working'],
    [{ status: 'WRAPPING_UP', plan: null }, 'summary'],
    [{ status: 'COMPLETED', plan: 'x' }, 'done'],
  ] as const)('%o is %s', (session, phase) => {
    expect(sessionPhase(session)).toBe(phase);
  });
});

describe('join window', () => {
  // Thursday 2026-11-26 6 PM PST = 2026-11-27T02:00Z
  const keys = ['thu-18'];

  it('opens 10 minutes before the start', () => {
    expect(joinableDeepWorkSession(keys, new Date('2026-11-27T01:49:00Z'))).toBeNull();
    expect(joinableDeepWorkSession(keys, new Date('2026-11-27T01:50:00Z'))?.startIso).toBe('2026-11-27T02:00:00.000Z');
  });

  it('stays open until the scheduled end', () => {
    expect(joinableDeepWorkSession(keys, new Date('2026-11-27T03:59:00Z'))).not.toBeNull();
    expect(joinableDeepWorkSession(keys, new Date('2026-11-27T04:00:00Z'))).toBeNull();
  });

  it('reports joinOpensIso so the card can switch its button', () => {
    const next = nextDeepWorkSession(keys, new Date('2026-11-24T18:00:00Z'))!;
    expect(next.joinOpensIso).toBe('2026-11-27T01:50:00.000Z');
    expect(canJoinNow(next, new Date('2026-11-24T18:00:00Z'))).toBe(false);
  });
});

describe('practiceModeEnabled', () => {
  it('follows the flag alone, in production too', () => {
    expect(practiceModeEnabled({ NODE_ENV: 'development', DEEP_WORK_PRACTICE_MODE: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(practiceModeEnabled({ NODE_ENV: 'production', DEEP_WORK_PRACTICE_MODE: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(practiceModeEnabled({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('host messages', () => {
  it('greets by first name and gives the end time in Pacific time', () => {
    const text = openingMessage('Sam Lee', new Date('2026-11-27T04:00:00Z'));
    expect(text).toMatch(/^Hi Sam!/);
    expect(text).toMatch(/until 8:00\sPM PT/);
  });

  it('celebrates attempted action items and links the notes', () => {
    const text = openingMessage('Sam Lee', new Date('2026-11-27T04:00:00Z'), false, {
      url: 'https://docs.google.com/document/d/abc/edit',
      attemptedItems: ['Watch the video', 'Explore the Discord'],
    });
    expect(text).toContain('✓ Watch the video\n✓ Explore the Discord');
    expect(text).toContain('Nice work!');
    expect(text).toContain('reread your monthly meeting notes to decide what to work on next: https://docs.google.com/document/d/abc/edit');
    expect(text).toMatch(/What do you plan to get done/);
  });

  it('links the notes without a celebration when nothing was attempted yet', () => {
    const text = openingMessage('Sam', new Date(), true, { url: 'https://docs.google.com/document/d/abc', attemptedItems: [] });
    expect(text).not.toContain('Nice work');
    expect(text).toContain('checked in with your partner');
    expect(text).toContain('https://docs.google.com/document/d/abc');
  });

  it('greets without a name', () => {
    expect(openingMessage(null, new Date())).toMatch(/^Hi! /);
    expect(firstName('   ')).toBeNull();
  });

  it('quotes the plan when wrapping up', () => {
    expect(wrapUpMessage('Finish my resume')).toContain('"Finish my resume"');
    expect(wrapUpMessage(null)).not.toContain('plan was');
  });
});

describe('validateStudentMessage', () => {
  it('accepts normal text and rejects empty or huge messages', () => {
    expect(validateStudentMessage('I will send 3 applications')).toBeNull();
    expect(validateStudentMessage('   ')).toEqual(expect.any(String));
    expect(validateStudentMessage(42)).toEqual(expect.any(String));
    expect(validateStudentMessage('x'.repeat(4001))).toEqual(expect.any(String));
  });
});

describe('toSessionView', () => {
  it('labels slots and practice sessions', () => {
    expect(sessionSlotLabel('mon-19')).toBe('Monday 7-9 PM');
    expect(sessionSlotLabel('practice')).toBe('Practice session');
    const view = toSessionView({
      id: 's1',
      slotKey: 'mon-19',
      scheduledStart: new Date('2026-12-01T03:00:00Z'),
      scheduledEnd: new Date('2026-12-01T05:00:00Z'),
      status: 'ACTIVE',
      plan: null,
      summary: null,
      wrapUpAt: null,
      endedAt: null,
    });
    expect(view).toMatchObject({ phase: 'planning', label: 'Monday 7-9 PM', scheduledEnd: '2026-12-01T05:00:00.000Z' });
  });
});

describe('required screen sharing', () => {
  it('is required while active until the first (30-minute) check, and only with LiveKit set up', () => {
    expect(screenShareRequired({ status: 'ACTIVE', livekitConfigured: true, firstCheckDone: false })).toBe(true);
    expect(screenShareRequired({ status: 'ACTIVE', livekitConfigured: true, firstCheckDone: true })).toBe(false);
    expect(screenShareRequired({ status: 'WRAPPING_UP', livekitConfigured: true, firstCheckDone: false })).toBe(false);
    expect(screenShareRequired({ status: 'ACTIVE', livekitConfigured: false, firstCheckDone: false })).toBe(false);
  });

  it('points to the partner check-in first when there are partners, and asks for the plan', () => {
    expect(openingMessage('Sam', new Date(), true)).toContain('Once you have checked in with your partner (step 1), tell me your plan');
    expect(openingMessage('Sam', new Date(), false)).not.toContain('partner');
    expect(openingMessage('Sam', new Date(), false)).toContain('What do you plan to get done');
  });
});

describe('shareReminderDelayMs', () => {
  const base = {
    status: 'ACTIVE' as const,
    shareRequired: true,
    nextScreenCheckAt: null,
    screenShareStartedAt: null,
    planSavedAt: '2026-11-27T03:00:00.000Z',
    screenShareStoppedAt: null,
  };
  const at = (iso: string) => Date.parse(iso);

  it('counts down to 5 minutes after the plan is saved', () => {
    expect(shareReminderDelayMs(base, false, at('2026-11-27T03:02:00Z'))).toBe(180_000);
    expect(shareReminderDelayMs(base, false, at('2026-11-27T03:09:00Z'))).toBe(0);
  });

  it('does not apply once they share, have shared before, or sharing is not required', () => {
    expect(shareReminderDelayMs(base, true, at('2026-11-27T03:02:00Z'))).toBeNull();
    expect(shareReminderDelayMs({ ...base, nextScreenCheckAt: '2026-11-27T03:40:00.000Z' }, false)).toBeNull();
    expect(shareReminderDelayMs({ ...base, shareRequired: false }, false)).toBeNull();
    expect(shareReminderDelayMs({ ...base, screenShareStartedAt: '2026-11-27T02:58:00.000Z' }, false)).toBeNull();
  });

  it('counts down to 2 minutes after they stop sharing during the first 30 minutes', () => {
    const stopped = { ...base, screenShareStartedAt: '2026-11-27T03:05:00.000Z', nextScreenCheckAt: '2026-11-27T03:35:00.000Z', screenShareStoppedAt: '2026-11-27T03:10:00.000Z' };
    expect(shareReminderDelayMs(stopped, false, at('2026-11-27T03:10:20Z'))).toBe(100_000);
    expect(shareReminderDelayMs(stopped, true, at('2026-11-27T03:10:20Z'))).toBeNull();
    expect(shareReminderDelayMs({ ...stopped, shareRequired: false }, false)).toBeNull();
  });

  it('waits for the plan', () => {
    expect(shareReminderDelayMs({ ...base, planSavedAt: null }, false)).toBeNull();
    expect(shareReminderDelayMs({ ...base, status: 'WRAPPING_UP' }, false)).toBeNull();
  });
});

describe('shareReminderMinutes', () => {
  it('is 5 minutes, shortened by the local override outside production', () => {
    const { shareReminderMinutes } = jest.requireActual('../lib/deep-work/sessions');
    expect(shareReminderMinutes(null, { NODE_ENV: 'development' })).toBe(5);
    expect(shareReminderMinutes(null, { NODE_ENV: 'development', DEEP_WORK_SHARE_REMINDER_MINUTES: '1' })).toBe(1);
    expect(shareReminderMinutes(null, { NODE_ENV: 'production', DEEP_WORK_SHARE_REMINDER_MINUTES: '1' })).toBe(5);
  });

  it('is 1 minute for practice sessions, in production too', () => {
    const { shareReminderMinutes } = jest.requireActual('../lib/deep-work/sessions');
    expect(shareReminderMinutes({ slotKey: 'practice' }, { NODE_ENV: 'production' })).toBe(1);
    expect(shareReminderMinutes({ slotKey: 'practice', practiceShareReminderMinutes: 3 }, { NODE_ENV: 'production' })).toBe(3);
    expect(shareReminderMinutes({ slotKey: 'thu-18', practiceShareReminderMinutes: 3 }, { NODE_ENV: 'production' })).toBe(5);
  });

  it('clamps URL practice timings and ignores junk', () => {
    const { clampPracticeMinutes } = jest.requireActual('../lib/deep-work/sessions');
    expect(clampPracticeMinutes('5', 'screenCheck')).toBe(5);
    expect(clampPracticeMinutes('0', 'screenCheck')).toBe(1);
    expect(clampPracticeMinutes('999', 'shareReminder')).toBe(30);
    expect(clampPracticeMinutes('0.25', 'shareReminder')).toBe(0.5);
    expect(clampPracticeMinutes('abc', 'screenCheck')).toBeNull();
    expect(clampPracticeMinutes(null, 'screenCheck')).toBeNull();
    expect(clampPracticeMinutes('', 'screenCheck')).toBeNull();
  });
});

describe('sessionSteps', () => {
  const base = {
    status: 'ACTIVE' as const,
    plan: null,
    checkInDoneAt: null,
    checkInSkipped: false,
    screenShareStartedAt: null,
    nextScreenCheckAt: null,
  };

  it('unlocks check-in, plan and share one after another', () => {
    expect(sessionSteps(base)).toEqual({ checkIn: 'current', plan: 'locked', share: 'locked', summary: 'locked' });
    const checkedIn = { ...base, checkInDoneAt: '2026-11-27T03:04:00.000Z' };
    expect(sessionSteps(checkedIn)).toEqual({ checkIn: 'done', plan: 'current', share: 'locked', summary: 'locked' });
    const planned = { ...checkedIn, plan: 'Send 5 applications' };
    expect(sessionSteps(planned)).toEqual({ checkIn: 'done', plan: 'done', share: 'current', summary: 'locked' });
    expect(sessionSteps({ ...planned, screenShareStartedAt: '2026-11-27T03:20:00.000Z' }).share).toBe('done');
  });

  it('skips check-in without a partner pod', () => {
    expect(sessionSteps({ ...base, checkInSkipped: true })).toMatchObject({ checkIn: 'done', plan: 'current' });
  });

  it('opens the summary with the wrap-up, whatever else is left', () => {
    expect(sessionSteps({ ...base, status: 'WRAPPING_UP' })).toEqual({
      checkIn: 'locked',
      plan: 'locked',
      share: 'locked',
      summary: 'current',
    });
    expect(sessionSteps({ ...base, status: 'COMPLETED', plan: 'x' }).summary).toBe('done');
  });

  it('starts the wrap-up 5 minutes before the end', () => {
    expect(new Date(wrapUpStartsAt('2026-11-27T05:00:00.000Z')).toISOString()).toBe('2026-11-27T04:55:00.000Z');
  });
});
