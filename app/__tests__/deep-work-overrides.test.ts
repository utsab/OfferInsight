import {
  moveTargets,
  upcomingWeekChanges,
  validateOverrideRequest,
  weekKey,
} from '@/app/lib/deep-work/overrides';
import { effectiveOccurrences, nextDeepWorkSession, joinableDeepWorkSession } from '@/app/lib/deep-work/slots';
import { buildInstructorDeepWorkView } from '@/app/lib/deep-work/instructor-view';

// Monday 2026-11-30, 10:00 AM PST. The week runs Mon Nov 30 - Sun Dec 6.
const NOW = new Date('2026-11-30T18:00:00Z');
const MON = new Date('2026-12-01T03:00:00Z'); // Mon Nov 30, 7 PM PST
const TUE = new Date('2026-12-01T22:00:00Z'); // Tue Dec 1, 2 PM
const WED = new Date('2026-12-02T22:00:00Z');
const THU = new Date('2026-12-04T02:00:00Z'); // Thu Dec 3, 6 PM
const SAT = new Date('2026-12-05T20:00:00Z');
const SUN = new Date('2026-12-06T20:00:00Z');
const NEXT_MON = new Date('2026-12-08T03:00:00Z');
const PICKS = ['mon-19', 'thu-18'];

const skip = (originalSlotKey: string, originalStart: Date) => ({ originalSlotKey, originalStart, newSlotKey: null, newStart: null });
const move = (originalSlotKey: string, originalStart: Date, newSlotKey: string, newStart: Date) => ({
  originalSlotKey,
  originalStart,
  newSlotKey,
  newStart,
});
const iso = (d: Date) => d.toISOString();

describe('weekKey', () => {
  it('groups Monday through Sunday (Pacific)', () => {
    expect(weekKey(MON)).toBe('2026-11-30');
    expect(weekKey(SUN)).toBe('2026-11-30');
    expect(weekKey(NEXT_MON)).toBe('2026-12-07');
  });
});

describe('effectiveOccurrences', () => {
  const window = [NOW, new Date('2026-12-07T08:00:00Z')] as const;

  it('lists the standing sessions with no changes', () => {
    expect(effectiveOccurrences(PICKS, [], ...window).map((o) => iso(o.start))).toEqual([iso(MON), iso(THU)]);
  });

  it('drops a skipped week', () => {
    expect(effectiveOccurrences(PICKS, [skip('mon-19', MON)], ...window).map((o) => o.slotKey)).toEqual(['thu-18']);
  });

  it('puts a moved week at its new time', () => {
    const result = effectiveOccurrences(PICKS, [move('mon-19', MON, 'wed-14', WED)], ...window);
    expect(result.map((o) => [o.slotKey, iso(o.start)])).toEqual([
      ['wed-14', iso(WED)],
      ['thu-18', iso(THU)],
    ]);
    expect(result[0].movedFrom).toEqual({ slotKey: 'mon-19', start: MON });
  });

  it('ignores a move of a slot the student no longer picks', () => {
    expect(effectiveOccurrences(['thu-18'], [move('mon-19', MON, 'wed-14', WED)], ...window).map((o) => o.slotKey)).toEqual(['thu-18']);
  });
});

describe('nextDeepWorkSession with changes', () => {
  it('skips past a skipped week', () => {
    expect(nextDeepWorkSession(PICKS, NOW, [skip('mon-19', MON)])?.startIso).toBe(iso(THU));
  });

  it('opens joining for a moved week at its new time, not the old one', () => {
    const changes = [move('mon-19', MON, 'wed-14', WED)];
    expect(joinableDeepWorkSession(PICKS, new Date(MON.getTime() - 5 * 60_000), changes)).toBeNull();
    const joinable = joinableDeepWorkSession(PICKS, new Date(WED.getTime() - 5 * 60_000), changes);
    expect(joinable).toMatchObject({ slotKey: 'wed-14', startIso: iso(WED), movedFromSlotKey: 'mon-19' });
  });
});

describe('moveTargets', () => {
  it('offers open slots the same week that have not started', () => {
    expect(moveTargets(PICKS, [], MON, NOW).map((t) => t.slotKey)).toEqual(['tue-14', 'wed-14', 'sat-12', 'sun-12']);
  });

  it('can move earlier in the week if that time is still ahead, but not onto their own Monday', () => {
    expect(moveTargets(PICKS, [], THU, NOW).map((t) => t.slotKey)).toEqual(['tue-14', 'wed-14', 'sat-12', 'sun-12']);
  });

  it('leaves out times already started and slots taken by another move', () => {
    const wedNoon = new Date('2026-12-02T20:00:00Z');
    const changes = [move('mon-19', MON, 'sat-12', SAT)];
    expect(moveTargets(PICKS, changes, THU, wedNoon).map((t) => t.slotKey)).toEqual(['wed-14', 'sun-12']);
  });

  it('never crosses into next week', () => {
    const satEvening = new Date('2026-12-06T02:00:00Z');
    expect(moveTargets(PICKS, [], NEXT_MON, satEvening).every((t) => weekKey(t.start) === '2026-12-07')).toBe(true);
  });
});

describe('validateOverrideRequest', () => {
  it('allows skipping or moving an upcoming standing session', () => {
    expect(validateOverrideRequest(PICKS, [], MON, null, NOW)).toBeNull();
    expect(validateOverrideRequest(PICKS, [], MON, { slotKey: 'wed-14', start: WED }, NOW)).toBeNull();
  });

  it('refuses a session that already started or is not theirs', () => {
    expect(validateOverrideRequest(PICKS, [], MON, null, new Date(MON.getTime() + 60_000))).toMatch(/already started/);
    expect(validateOverrideRequest(PICKS, [], TUE, null, NOW)).toMatch(/isn't one of your/);
  });

  it('refuses moving to another week or onto their own session', () => {
    expect(validateOverrideRequest(PICKS, [], THU, { slotKey: 'mon-19', start: NEXT_MON }, NOW)).toMatch(/same week/);
    expect(validateOverrideRequest(PICKS, [], MON, { slotKey: 'thu-18', start: THU }, NOW)).toMatch(/same week/);
  });

  it('refuses changing a week whose moved session already started', () => {
    const changes = [move('thu-18', THU, 'tue-14', TUE)];
    expect(validateOverrideRequest(PICKS, changes, THU, null, new Date(TUE.getTime() + 60_000))).toMatch(/moved session/);
  });
});

describe('upcomingWeekChanges', () => {
  it('lists this week and next with their state', () => {
    const rows = upcomingWeekChanges(PICKS, [skip('mon-19', MON), move('thu-18', THU, 'sat-12', SAT)], NOW);
    expect(rows.map((r) => [r.slotKey, r.status])).toEqual([
      ['mon-19', 'skipped'],
      ['thu-18', 'moved'],
      ['mon-19', 'scheduled'],
      ['thu-18', 'scheduled'],
    ]);
    expect(rows[1].newLabel).toBe('Sat, Dec 5, 12-2 PM');
    expect(rows[0].label).toBe('Mon, Nov 30, 7-9 PM');
    expect(rows[2].moveOptions.length).toBeGreaterThan(0);
  });

  it('keeps showing a past session moved later in the week, but locked', () => {
    const afterMon = new Date('2026-12-01T06:00:00Z');
    const rows = upcomingWeekChanges(PICKS, [move('mon-19', MON, 'sat-12', SAT)], afterMon);
    expect(rows[0]).toMatchObject({ slotKey: 'mon-19', status: 'moved', canChange: false });
  });
});

describe('instructor view of skips and moves', () => {
  const base = {
    status: 'COMPLETED' as const,
    plan: null,
    summary: null,
    firstCheckOnTrack: true,
    screenShareStartedAt: null,
    nextScreenCheckAt: null,
  };

  it('lists changes, tags the moved session, and measures Late from the new start', () => {
    const view = buildInstructorDeepWorkView({
      slotKeys: PICKS,
      sessions: [
        { ...base, id: 's1', slotKey: 'wed-14', scheduledStart: WED, scheduledEnd: new Date(WED.getTime() + 7_200_000), startedAt: new Date(WED.getTime() + 12 * 60_000) },
      ],
      absences: [{ id: 'a1', slotKey: 'thu-18', occurrenceStart: THU, emailedAt: null }],
      overrides: [
        { id: 'o1', ...move('mon-19', MON, 'wed-14', WED), createdAt: NOW },
        { id: 'o2', ...skip('thu-18', THU), createdAt: NOW },
      ],
    });
    expect(view.stats).toMatchObject({ attended: 1, late: 1, skipped: 1, moved: 1, absences: 1 });
    expect(view.history.map((h) => `${h.kind}:${h.id}`)).toEqual(['absence:a1', 'session:s1', 'change:o1']);
    expect(view.history.find((h) => h.id === 'a1')).toMatchObject({ skipped: true });
    const s1 = view.history.find((h) => h.id === 's1');
    expect(s1).toMatchObject({ lateMinutes: 12, movedFromStart: iso(MON) });
  });
});
