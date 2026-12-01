/**
 * Deep Work pods: students in the same slot are paired at random (a trio when there's an
 * odd number) and work side by side in one LiveKit room. These are the pure rules, kept
 * free of Prisma so they can be unit tested; app/lib/deep-work/pods.ts applies them.
 */

/** Anyone still alone this long after the start joins a pair (the same mark as Late, DEEP_WORK_LATE_GRACE_MINUTES). */
export const POD_TRIO_MERGE_MINUTES = 10;

/** How often the room page checks its pod (and so how quickly pairing shows up). */
export const POD_POLL_MS = 20_000;

/** How long a practice pod stays open to a second practice session. */
export const PRACTICE_POD_WINDOW_MINUTES = 120;

export type Rng = () => number;

export function podRoomName(podId: string): string {
  return `dwp-${podId}`;
}

/** A shuffled copy (Fisher-Yates). */
export function shuffle<T>(items: readonly T[], rng: Rng = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function pickRandom<T>(items: readonly T[], rng: Rng = Math.random): T | null {
  if (items.length === 0) return null;
  return items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
}

/**
 * The start-of-session shuffle: random pairs, with the odd one out added to the last pair.
 * One student gets a pod of their own (they wait for a late joiner).
 */
export function splitIntoPods<T>(items: readonly T[], rng: Rng = Math.random): T[][] {
  const shuffled = shuffle(items, rng);
  const pods: T[][] = [];
  for (let i = 0; i + 1 < shuffled.length; i += 2) pods.push([shuffled[i], shuffled[i + 1]]);
  if (shuffled.length % 2 === 1) {
    const last = shuffled[shuffled.length - 1];
    if (pods.length > 0) pods[pods.length - 1].push(last);
    else pods.push([last]);
  }
  return pods;
}

/** True once a student still alone should be added to a pair. */
export function pastTrioMerge(scheduledStart: Date, now: Date): boolean {
  return now.getTime() >= scheduledStart.getTime() + POD_TRIO_MERGE_MINUTES * 60_000;
}

export type PodSnapshot = {
  id: string;
  /** Every session in the pod, including ones that ended or left */
  members: { sessionId: string; active: boolean }[];
};

/**
 * Where a student should be right now, given the other pods of their slot occurrence.
 * - `{ kind: 'stay' }`: keep the current pod (or keep waiting before the start).
 * - `{ kind: 'join', podId }`: move into that pod.
 * - `{ kind: 'new' }`: start a pod of their own and wait for a partner.
 *
 * Rules: someone waiting alone is joined first. After the 10-minute mark, a student still
 * alone joins a random pair (making a trio). A student whose partner left stays where they
 * are: a pod that ever had two members is never "waiting" again.
 */
export function podDecision(params: {
  sessionId: string;
  currentPodId: string | null;
  pods: PodSnapshot[];
  pastMerge: boolean;
  rng?: Rng;
}): { kind: 'stay' } | { kind: 'join'; podId: string } | { kind: 'new' } {
  const { sessionId, currentPodId, pods, pastMerge, rng = Math.random } = params;
  const current = currentPodId ? pods.find((p) => p.id === currentPodId) : undefined;
  if (current && current.members.length > 1) return { kind: 'stay' };

  const others = pods.filter((p) => p.id !== currentPodId);
  const waiting = others.filter(
    (p) => p.members.length === 1 && p.members[0].active && p.members[0].sessionId !== sessionId
  );
  const pick = pickRandom(waiting, rng);
  if (pick) return { kind: 'join', podId: pick.id };

  if (pastMerge) {
    const pairs = others.filter((p) => p.members.length === 2 && p.members.every((m) => m.active));
    const pair = pickRandom(pairs, rng);
    if (pair) return { kind: 'join', podId: pair.id };
  }
  return current ? { kind: 'stay' } : { kind: 'new' };
}
