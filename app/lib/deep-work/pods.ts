/**
 * Puts Deep Work sessions into pods (pairs, or a trio for the odd one out) and describes a
 * student's pod for the room page. Runs on join and on the room page's pod check every
 * POD_POLL_MS, so pairing needs no cron. See pod-rules.ts for the rules themselves.
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { livekitConfig } from '@/app/lib/deep-work/livekit';
import {
  PRACTICE_POD_WINDOW_MINUTES,
  POD_POLL_MS,
  pastTrioMerge,
  podDecision,
  podRoomName,
  splitIntoPods,
  type PodSnapshot,
  type Rng,
} from '@/app/lib/deep-work/pod-rules';
import { firstName, PRACTICE_SLOT_KEY } from '@/app/lib/deep-work/sessions';
import { prisma } from '@/db';

type Tx = Prisma.TransactionClient;

type PodSession = {
  id: string;
  slotKey: string;
  scheduledStart: Date;
  status: 'ACTIVE' | 'WRAPPING_UP' | 'COMPLETED';
  podId: string | null;
  podRemovedAt: Date | null;
};

const podSessionSelect = {
  id: true,
  slotKey: true,
  scheduledStart: true,
  status: true,
  podId: true,
  podRemovedAt: true,
} as const;

async function createPod(tx: Tx, slotKey: string, scheduledStart: Date, sessionIds: string[]) {
  const id = randomUUID();
  await tx.deepWorkPod.create({ data: { id, slotKey, scheduledStart, livekitRoom: podRoomName(id) } });
  await tx.deepWorkSession.updateMany({ where: { id: { in: sessionIds } }, data: { podId: id } });
  return id;
}

/** The pods a session could join: its own slot occurrence, or recent practice pods. */
async function candidatePods(tx: Tx, session: PodSession, now: Date): Promise<PodSnapshot[]> {
  const where: Prisma.DeepWorkPodWhereInput =
    session.slotKey === PRACTICE_SLOT_KEY
      ? {
          slotKey: PRACTICE_SLOT_KEY,
          createdAt: { gt: new Date(now.getTime() - PRACTICE_POD_WINDOW_MINUTES * 60_000) },
        }
      : { slotKey: session.slotKey, scheduledStart: session.scheduledStart };
  const pods = await tx.deepWorkPod.findMany({
    where,
    include: { sessions: { select: { id: true, status: true, scheduledEnd: true, podRemovedAt: true } } },
  });
  return pods.map((p) => ({
    id: p.id,
    members: p.sessions.map((s) => ({
      sessionId: s.id,
      active: s.status === 'ACTIVE' && s.scheduledEnd.getTime() > now.getTime() && !s.podRemovedAt,
    })),
  }));
}

/** Shuffle everyone who joined before the start into pods, once per slot occurrence. */
async function runStartShuffle(tx: Tx, session: PodSession, rng: Rng) {
  const key = { slotKey: session.slotKey, scheduledStart: session.scheduledStart };
  const done = await tx.deepWorkPairingRound.findUnique({ where: { slotKey_scheduledStart: key } });
  if (done) return;
  const waiting = await tx.deepWorkSession.findMany({
    where: { ...key, status: 'ACTIVE', podId: null },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const group of splitIntoPods(waiting.map((s) => s.id), rng)) {
    await createPod(tx, session.slotKey, session.scheduledStart, group);
  }
  await tx.deepWorkPairingRound.create({ data: key });
}

/**
 * Make sure this session is in the right pod right now. Does nothing without LiveKit,
 * before the slot starts (students wait for the shuffle), or once the session is over.
 */
export async function ensurePod(sessionId: string, now = new Date(), rng: Rng = Math.random): Promise<void> {
  if (!livekitConfig()) return;
  const before = await prisma.deepWorkSession.findUnique({ where: { id: sessionId }, select: podSessionSelect });
  // Removed by an instructor: they finish solo and are never paired again this session.
  if (!before || before.status !== 'ACTIVE' || before.podRemovedAt) return;
  const practice = before.slotKey === PRACTICE_SLOT_KEY;
  if (!practice && now < before.scheduledStart) return;

  const lockKey = practice
    ? 'deep-work-pod:practice'
    : `deep-work-pod:${before.slotKey}:${before.scheduledStart.toISOString()}`;

  await prisma.$transaction(async (tx) => {
    // One pairing at a time per slot occurrence, so two students can't grab the same partner.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    if (!practice) await runStartShuffle(tx, before, rng);

    const session = await tx.deepWorkSession.findUnique({ where: { id: sessionId }, select: podSessionSelect });
    if (!session || session.status !== 'ACTIVE' || session.podRemovedAt) return;
    const pods = await candidatePods(tx, session, now);
    const decision = podDecision({
      sessionId,
      currentPodId: session.podId,
      pods,
      // Practice pods have no start time to wait for; a second practice session just joins.
      pastMerge: !practice && pastTrioMerge(session.scheduledStart, now),
      rng,
    });
    if (decision.kind === 'stay') return;
    if (decision.kind === 'new') {
      await createPod(tx, session.slotKey, practice ? now : session.scheduledStart, [sessionId]);
      return;
    }
    const oldPodId = session.podId;
    await tx.deepWorkSession.update({ where: { id: sessionId }, data: { podId: decision.podId } });
    // The pod they waited in alone is empty now.
    if (oldPodId) await tx.deepWorkPod.deleteMany({ where: { id: oldPodId, sessions: { none: {} } } });
  });
}

export type DeepWorkPodPartner = {
  /** LiveKit identity (the partner's user id) */
  identity: string;
  name: string;
  /** False once the partner ended their session */
  active: boolean;
};

export type DeepWorkPodPayload = {
  /** Pods need LiveKit; without it the room runs solo */
  enabled: boolean;
  /** waiting_for_start: joined early; waiting_for_partner: alone in a pod; paired: has partners; solo: session over or no pod */
  state: 'waiting_for_start' | 'waiting_for_partner' | 'paired' | 'solo';
  /** Pairing happens at this time (the slot start) */
  pairsAtIso: string;
  /** The pod's LiveKit room, or null before pairing */
  room: string | null;
  partners: DeepWorkPodPartner[];
  /** The student's own LiveKit identity (their user id), to tell their chat messages apart */
  you: string;
  /** The student already clicked "Got it" on the partner notice */
  noticeSeen: boolean;
  /** An instructor moved the student out of their pod to work solo */
  removedByInstructor: boolean;
  pollMs: number;
};

/** What the room page shows about the student's pod. */
export async function podPayload(sessionId: string, userId: string, now = new Date()): Promise<DeepWorkPodPayload> {
  const [session, user] = await Promise.all([
    prisma.deepWorkSession.findUniqueOrThrow({
      where: { id: sessionId },
      select: {
        slotKey: true,
        scheduledStart: true,
        status: true,
        podRemovedAt: true,
        pod: {
          select: {
            livekitRoom: true,
            sessions: {
              select: {
                id: true,
                status: true,
                scheduledEnd: true,
                podRemovedAt: true,
                user: { select: { id: true, name: true } },
              },
              orderBy: { createdAt: 'asc' },
            },
          },
        },
      },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { podNoticeSeenAt: true } }),
  ]);
  const enabled = livekitConfig() !== null;
  const removed = Boolean(session.podRemovedAt);
  const pod = removed ? null : session.pod;
  const partners: DeepWorkPodPartner[] = (pod?.sessions ?? [])
    .filter((s) => s.id !== sessionId)
    .map((s) => ({
      identity: s.user.id,
      name: firstName(s.user.name) ?? 'Your partner',
      active: s.status === 'ACTIVE' && s.scheduledEnd.getTime() > now.getTime() && !s.podRemovedAt,
    }));
  const practice = session.slotKey === PRACTICE_SLOT_KEY;
  let state: DeepWorkPodPayload['state'];
  if (removed) state = 'solo';
  else if (!enabled || session.status !== 'ACTIVE') state = pod && partners.length > 0 ? 'paired' : 'solo';
  else if (!pod) state = !practice && now < session.scheduledStart ? 'waiting_for_start' : 'waiting_for_partner';
  else if (partners.length === 0) state = 'waiting_for_partner';
  else state = 'paired';
  return {
    enabled,
    state,
    pairsAtIso: session.scheduledStart.toISOString(),
    room: pod?.livekitRoom ?? null,
    partners,
    you: userId,
    noticeSeen: user?.podNoticeSeenAt != null,
    removedByInstructor: removed,
    pollMs: POD_POLL_MS,
  };
}
