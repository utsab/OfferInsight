import {
  pastTrioMerge,
  pickRandom,
  podDecision,
  podRoomName,
  POD_TRIO_MERGE_MINUTES,
  shuffle,
  splitIntoPods,
  type PodSnapshot,
} from '@/app/lib/deep-work/pod-rules';
import { DEEP_WORK_LATE_GRACE_MINUTES } from '@/app/lib/deep-work/instructor-view';

/** A repeatable "random" sequence. */
function seq(...values: number[]) {
  let i = 0;
  return () => values[i++ % values.length];
}

const pod = (id: string, ...members: Array<[string, boolean]>): PodSnapshot => ({
  id,
  members: members.map(([sessionId, active]) => ({ sessionId, active })),
});

describe('splitIntoPods', () => {
  it('pairs an even number of students', () => {
    const pods = splitIntoPods(['a', 'b', 'c', 'd'], seq(0));
    expect(pods.map((p) => p.length)).toEqual([2, 2]);
    expect(pods.flat().sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('adds the odd one out to the last pair, making a trio', () => {
    const pods = splitIntoPods(['a', 'b', 'c', 'd', 'e'], seq(0.3, 0.7));
    expect(pods.map((p) => p.length)).toEqual([2, 3]);
    expect(pods.flat().sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('makes a trio from three students', () => {
    expect(splitIntoPods(['a', 'b', 'c']).map((p) => p.length)).toEqual([3]);
  });

  it('gives a lone student a pod of their own, and nobody none', () => {
    expect(splitIntoPods(['a'])).toEqual([['a']]);
    expect(splitIntoPods([])).toEqual([]);
  });

  it('shuffles, so the pairs depend on the random numbers', () => {
    const ids = ['a', 'b', 'c', 'd'];
    expect(splitIntoPods(ids, seq(0.99))).not.toEqual(splitIntoPods(ids, seq(0)));
  });
});

describe('shuffle and pickRandom', () => {
  it('keeps every item and leaves the input alone', () => {
    const input = [1, 2, 3, 4, 5];
    const out = shuffle(input, seq(0.5, 0.1, 0.9));
    expect(out.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(input).toEqual([1, 2, 3, 4, 5]);
  });

  it('picks within range, or null from nothing', () => {
    expect(pickRandom(['x', 'y'], () => 0.999999)).toBe('y');
    expect(pickRandom(['x', 'y'], () => 0)).toBe('x');
    expect(pickRandom([], () => 0.5)).toBeNull();
  });
});

describe('pastTrioMerge', () => {
  const start = new Date('2026-12-02T03:00:00Z');
  it('switches on 10 minutes after the start, the same mark as Late', () => {
    expect(POD_TRIO_MERGE_MINUTES).toBe(DEEP_WORK_LATE_GRACE_MINUTES);
    expect(pastTrioMerge(start, new Date('2026-12-02T03:09:59Z'))).toBe(false);
    expect(pastTrioMerge(start, new Date('2026-12-02T03:10:00Z'))).toBe(true);
  });
});

describe('podDecision', () => {
  it('joins someone waiting alone', () => {
    const pods = [pod('p1', ['s1', true], ['s2', true]), pod('p2', ['s3', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: false })).toEqual({
      kind: 'join',
      podId: 'p2',
    });
  });

  it('picks at random among several people waiting', () => {
    const pods = [pod('p1', ['s1', true]), pod('p2', ['s2', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: false, rng: () => 0 })).toEqual({
      kind: 'join',
      podId: 'p1',
    });
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: false, rng: () => 0.9 })).toEqual({
      kind: 'join',
      podId: 'p2',
    });
  });

  it("doesn't join someone waiting whose session already ended", () => {
    const pods = [pod('p1', ['s1', false])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: false })).toEqual({ kind: 'new' });
  });

  it('before the 10-minute mark, starts a new pod instead of joining a pair', () => {
    const pods = [pod('p1', ['s1', true], ['s2', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: false })).toEqual({ kind: 'new' });
  });

  it('after the 10-minute mark, joins a random pair to make a trio', () => {
    const pods = [pod('p1', ['s1', true], ['s2', true]), pod('p2', ['s3', true], ['s4', true], ['s5', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: true })).toEqual({
      kind: 'join',
      podId: 'p1',
    });
  });

  it('only starts a new pod late when every pod is already a trio', () => {
    const pods = [pod('p1', ['s1', true], ['s2', true], ['s3', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: null, pods, pastMerge: true })).toEqual({ kind: 'new' });
  });

  it('moves a student who waited alone into a pair at the 10-minute mark', () => {
    const pods = [pod('mine', ['me', true]), pod('p1', ['s1', true], ['s2', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: 'mine', pods, pastMerge: false })).toEqual({ kind: 'stay' });
    expect(podDecision({ sessionId: 'me', currentPodId: 'mine', pods, pastMerge: true })).toEqual({
      kind: 'join',
      podId: 'p1',
    });
  });

  it("doesn't make a trio with a pair where one partner already left", () => {
    const pods = [pod('mine', ['me', true]), pod('p1', ['s1', true], ['s2', false])];
    expect(podDecision({ sessionId: 'me', currentPodId: 'mine', pods, pastMerge: true })).toEqual({ kind: 'stay' });
  });

  it('keeps a student whose partner left where they are, and never matches others with them', () => {
    const pods = [pod('p1', ['me', true], ['gone', false])];
    expect(podDecision({ sessionId: 'me', currentPodId: 'p1', pods, pastMerge: true })).toEqual({ kind: 'stay' });
    expect(podDecision({ sessionId: 'late', currentPodId: null, pods, pastMerge: false })).toEqual({ kind: 'new' });
  });

  it('keeps a paired student in their pod', () => {
    const pods = [pod('p1', ['me', true], ['s1', true]), pod('p2', ['s2', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: 'p1', pods, pastMerge: true })).toEqual({ kind: 'stay' });
  });

  it('pairs two students who both ended up waiting alone', () => {
    const pods = [pod('mine', ['me', true]), pod('p2', ['s2', true])];
    expect(podDecision({ sessionId: 'me', currentPodId: 'mine', pods, pastMerge: false })).toEqual({
      kind: 'join',
      podId: 'p2',
    });
  });

  it('names pod rooms dwp-<id>', () => {
    expect(podRoomName('abc')).toBe('dwp-abc');
  });
});
