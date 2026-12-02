/**
 * Deep Work Slack notifications. Every function here is best-effort: it logs and swallows
 * errors so a Slack outage never breaks joining, chatting or screen checks, and it does
 * nothing when SLACK_BOT_TOKEN isn't set.
 *
 * Messages:
 * - PRE_SESSION: 30 minutes before each slot (queued by the daily cron and on slot changes)
 * - NO_SHOW: 5 minutes after a slot starts, queued with PRE_SESSION, cancelled when they join
 * - SHARE_REMINDER: 5 minutes after the plan is saved (step 3 opens), cancelled as soon as screen sharing starts
 * - SHARE_STOPPED: 2 minutes after they stop sharing during the first 30 minutes, cancelled when they reshare
 * - drift nudge: sent right away when the 30-minute check finds them off their plan
 * - SUMMARY_NUDGE: 5 minutes after the session ends, cancelled when the summary is saved
 * - summary DM: their summary, sent when they save it
 */
import { Prisma } from '@prisma/client';
import { livekitConfig } from '@/app/lib/deep-work/livekit';
import { SHARE_STOPPED_REMINDER_MINUTES, sessionSlotLabel, shareReminderMinutes } from '@/app/lib/deep-work/sessions';
import { overrideWhere } from '@/app/lib/deep-work/overrides';
import { DEEP_WORK_SESSION_MINUTES, effectiveOccurrences, type DeepWorkOverrideRow } from '@/app/lib/deep-work/slots';
import { SlackClient, slackClient } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

export const PRE_SESSION_REMINDER_MINUTES = 30;
export const SUMMARY_NUDGE_MINUTES = 5;
export const NO_SHOW_NUDGE_MINUTES = 5;
/** The daily cron queues reminders this far ahead (a day plus slack for a late run). */
export const REMINDER_HORIZON_HOURS = 36;

type Kind = 'PRE_SESSION' | 'NO_SHOW' | 'SHARE_REMINDER' | 'SUMMARY_NUDGE' | 'SHARE_STOPPED';

export function appUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.AUTH_URL || env.NEXTAUTH_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

function pacificTime(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

// ---- Message text (pure, so it can be tested) ----

export function preSessionText(slotKey: string, start: Date, url = appUrl()): string {
  return (
    `Your Deep Work session (${sessionSlotLabel(slotKey)} PT) starts at ${pacificTime(start)}, in 30 minutes. ` +
    `Joining opens 10 minutes before: ${url}/dashboard\n` +
    `Can't make it? Skip or move this week's session before it starts: ${url}/account#deep-work`
  );
}

export function noShowText(slotKey: string, url = appUrl()): string {
  return (
    `Your Deep Work session (${sessionSlotLabel(slotKey)} PT) started 5 minutes ago and you haven't joined yet. ` +
    `It's not too late, so jump in: ${url}/dashboard`
  );
}

export function shareReminderText(sessionId: string, url = appUrl()): string {
  return (
    "Your Deep Work plan is set, but you haven't shared your screen yet (step 3). " +
    `The app requires screen sharing for your first 30 minutes of work: ${url}/deep-work/${sessionId}`
  );
}

export function driftText(hostMessage: string, sessionId: string, url = appUrl()): string {
  return `Your 30-minute Deep Work check-in: ${hostMessage} You've got this, so jump back in: ${url}/deep-work/${sessionId}`;
}

export function shareStoppedText(sessionId: string, url = appUrl()): string {
  return (
    'You stopped sharing your screen in Deep Work. The app requires screen sharing for your first 30 minutes ' +
    `of work. Share again here: ${url}/deep-work/${sessionId}`
  );
}

export function summaryNudgeText(slotKey: string, sessionId: string, url = appUrl()): string {
  return (
    `Your Deep Work session (${sessionSlotLabel(slotKey)}) has ended. ` +
    `Take a minute to write your summary of what you got done: ${url}/deep-work/${sessionId}`
  );
}

export function summaryText(slotKey: string, plan: string | null, summary: string): string {
  const planLine = plan ? `\nPlan: ${plan}` : '';
  return `Nice work in Deep Work (${sessionSlotLabel(slotKey)}).${planLine}\nSummary: ${summary}`;
}

/**
 * Sessions whose 30-minute reminder should be queued now (after one-week skips and moves):
 * the reminder time is still at least a minute away and the session starts within the horizon.
 */
export function upcomingReminderOccurrences(
  slotKeys: readonly string[],
  now = new Date(),
  horizonHours = REMINDER_HORIZON_HOURS,
  overrides: readonly DeepWorkOverrideRow[] = []
): { slotKey: string; start: Date; postAt: Date }[] {
  // Start looking after the reminder window so a session about to start isn't picked.
  const from = new Date(now.getTime() + (PRE_SESSION_REMINDER_MINUTES + 1) * 60_000);
  const to = new Date(now.getTime() + horizonHours * 3_600_000 + 1);
  return effectiveOccurrences(slotKeys, overrides, from, to)
    .map((occ) => ({
      slotKey: occ.slotKey,
      start: occ.start,
      postAt: new Date(occ.start.getTime() - PRE_SESSION_REMINDER_MINUTES * 60_000),
    }))
    .filter((occ) => occ.postAt.getTime() > now.getTime() + 60_000);
}

// ---- Slack plumbing ----

async function safely(label: string, fn: (client: SlackClient) => Promise<void>, client = slackClient()) {
  if (!client) return;
  try {
    await fn(client);
  } catch (error) {
    console.error(`Deep Work Slack ${label} failed:`, error instanceof Error ? error.message : error);
  }
}

/** The email to find a student by in Slack: their Slack email if they set one, else their sign-in email. */
export function slackLookupEmail(user: { email: string | null; slackEmail: string | null }): string | null {
  return user.slackEmail?.trim() || user.email?.trim() || null;
}

/** Look a student up in Slack now (after they change their Slack email) and save the match. */
export async function matchSlackUser(userId: string, client = slackClient()): Promise<boolean | null> {
  if (!client) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, slackEmail: true } });
  const email = user ? slackLookupEmail(user) : null;
  if (!email) return false;
  try {
    const slackUserId = await client.lookupUserIdByEmail(email);
    await prisma.user.update({ where: { id: userId }, data: { slackUserId } });
    return slackUserId !== null;
  } catch (error) {
    console.error('Deep Work Slack match failed:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** The DM channel for a student, matching them to Slack by email the first time. */
async function dmChannelFor(client: SlackClient, userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, slackEmail: true, slackUserId: true },
  });
  if (!user) return null;
  let slackUserId = user.slackUserId;
  if (!slackUserId) {
    const email = slackLookupEmail(user);
    if (!email) return null;
    slackUserId = await client.lookupUserIdByEmail(email);
    if (!slackUserId) return null; // not in the Slack workspace
    await prisma.user.update({ where: { id: userId }, data: { slackUserId } });
  }
  return client.openDm(slackUserId);
}

async function queue(
  client: SlackClient,
  params: { userId: string; kind: Kind; slotKey: string; occurrenceStart: Date; sessionId?: string; text: string; postAt: Date }
) {
  const key = { userId_kind_occurrenceStart: { userId: params.userId, kind: params.kind, occurrenceStart: params.occurrenceStart } };
  const exists = await prisma.deepWorkSlackMessage.findUnique({ where: key });
  if (exists) {
    // A reminder cancelled by a schedule change (skip, then undo) can be queued again. Others
    // stay cancelled: those were cancelled because the student joined, shared or summarized.
    // SHARE_STOPPED is cancelled by resharing, so stopping again queues it again.
    const requeue =
      Boolean(exists.cancelledAt) &&
      (params.kind === 'PRE_SESSION' || params.kind === 'NO_SHOW' || params.kind === 'SHARE_STOPPED');
    if (!requeue) return;
    await prisma.deepWorkSlackMessage.delete({ where: key });
  }
  const channel = await dmChannelFor(client, params.userId);
  if (!channel) return;
  const slackMessageId = await client.scheduleMessage(channel, params.text, params.postAt);
  try {
    await prisma.deepWorkSlackMessage.create({
      data: {
        userId: params.userId,
        kind: params.kind,
        slotKey: params.slotKey,
        occurrenceStart: params.occurrenceStart,
        sessionId: params.sessionId ?? null,
        slackChannel: channel,
        slackMessageId,
        postAt: params.postAt,
      },
    });
  } catch (error) {
    // Another request queued the same message first: drop our duplicate.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      await client.deleteScheduledMessage(channel, slackMessageId);
      return;
    }
    throw error;
  }
}

async function cancel(client: SlackClient, where: Prisma.DeepWorkSlackMessageWhereInput) {
  const rows = await prisma.deepWorkSlackMessage.findMany({
    where: { ...where, cancelledAt: null, postAt: { gt: new Date() } },
  });
  for (const row of rows) {
    await client.deleteScheduledMessage(row.slackChannel, row.slackMessageId);
    await prisma.deepWorkSlackMessage.update({ where: { id: row.id }, data: { cancelledAt: new Date() } });
  }
}

async function sendNow(client: SlackClient, userId: string, text: string) {
  const channel = await dmChannelFor(client, userId);
  if (channel) await client.postMessage(channel, text);
}

// ---- What the routes and the cron call ----

/**
 * Queue the 30-minute reminder and the 5-minute "you haven't joined" nudge for the student's
 * upcoming sessions, and cancel both for sessions they dropped, skipped or moved away from.
 * Loads the student's one-week skips/moves unless they're passed in.
 */
export async function syncPreSessionReminders(
  userId: string,
  slotKeys: readonly string[],
  now = new Date(),
  client = slackClient(),
  overrides?: readonly DeepWorkOverrideRow[]
) {
  await safely(
    'pre-session reminders',
    async (c) => {
      const changes =
        overrides ??
        (await prisma.deepWorkOverride.findMany({
          where: { userId, ...overrideWhere(now) },
          select: { originalSlotKey: true, originalStart: true, newSlotKey: true, newStart: true },
        }));
      // Every session still expected, from ones running now (their no-show nudge may be pending)
      // to past the horizon (anything queued so far starts before then).
      const keep = effectiveOccurrences(
        slotKeys,
        changes,
        new Date(now.getTime() - DEEP_WORK_SESSION_MINUTES * 60_000),
        new Date(now.getTime() + (REMINDER_HORIZON_HOURS + 2) * 3_600_000)
      ).map((occ) => occ.start);
      await cancel(c, { userId, kind: { in: ['PRE_SESSION', 'NO_SHOW'] }, occurrenceStart: { notIn: keep } });
      for (const occ of upcomingReminderOccurrences(slotKeys, now, REMINDER_HORIZON_HOURS, changes)) {
        await queue(c, {
          userId,
          kind: 'PRE_SESSION',
          slotKey: occ.slotKey,
          occurrenceStart: occ.start,
          text: preSessionText(occ.slotKey, occ.start),
          postAt: occ.postAt,
        });
        await queue(c, {
          userId,
          kind: 'NO_SHOW',
          slotKey: occ.slotKey,
          occurrenceStart: occ.start,
          text: noShowText(occ.slotKey),
          postAt: new Date(occ.start.getTime() + NO_SHOW_NUDGE_MINUTES * 60_000),
        });
      }
    },
    client
  );
}

type JoinedSession = { id: string; userId: string; slotKey: string; scheduledStart: Date; scheduledEnd: Date; startedAt: Date };

/**
 * On join: cancel the "you haven't joined" nudge for this slot, and queue the
 * end-of-session summary nudge. (The share reminder waits for the plan: onPlanSaved.)
 */
export async function onSessionJoined(session: JoinedSession, client = slackClient()) {
  await safely(
    'join messages',
    async (c) => {
      await cancel(c, { userId: session.userId, kind: 'NO_SHOW', occurrenceStart: session.scheduledStart });
      await queue(c, {
        userId: session.userId,
        kind: 'SUMMARY_NUDGE',
        slotKey: session.slotKey,
        occurrenceStart: session.scheduledStart,
        sessionId: session.id,
        text: summaryNudgeText(session.slotKey, session.id),
        postAt: new Date(session.scheduledEnd.getTime() + SUMMARY_NUDGE_MINUTES * 60_000),
      });
    },
    client
  );
}

/**
 * The first plan was saved, so step 3 (share your screen) is open: queue the share
 * reminder 5 minutes out, unless they already shared this session.
 */
export async function onPlanSaved(
  session: {
    id: string;
    userId: string;
    slotKey: string;
    scheduledStart: Date;
    planSavedAt: Date;
    practiceShareReminderMinutes?: number | null;
    screenShareStartedAt: Date | null;
    nextScreenCheckAt: Date | null;
  },
  client = slackClient()
) {
  if (!livekitConfig() || session.screenShareStartedAt || session.nextScreenCheckAt) return;
  await safely(
    'share reminder',
    (c) =>
      queue(c, {
        userId: session.userId,
        kind: 'SHARE_REMINDER',
        slotKey: session.slotKey,
        occurrenceStart: session.scheduledStart,
        sessionId: session.id,
        text: shareReminderText(session.id),
        postAt: new Date(session.planSavedAt.getTime() + shareReminderMinutes(session) * 60_000),
      }),
    client
  );
}

export async function onScreenShareStarted(sessionId: string, client = slackClient()) {
  await safely('share reminder cancel', (c) => cancel(c, { sessionId, kind: { in: ['SHARE_REMINDER', 'SHARE_STOPPED'] } }), client);
}

/** They stopped sharing during the first 30 minutes: nudge them in 2 minutes unless they reshare. */
export async function onScreenShareStoppedEarly(
  session: { id: string; userId: string; slotKey: string; scheduledStart: Date },
  stoppedAt: Date,
  client = slackClient()
) {
  await safely(
    'share stopped nudge',
    (c) =>
      queue(c, {
        userId: session.userId,
        kind: 'SHARE_STOPPED',
        slotKey: session.slotKey,
        occurrenceStart: session.scheduledStart,
        sessionId: session.id,
        text: shareStoppedText(session.id),
        postAt: new Date(stoppedAt.getTime() + SHARE_STOPPED_REMINDER_MINUTES * 60_000),
      }),
    client
  );
}

/** The 30-minute check found them off their plan. */
export async function onDriftedAtFirstCheck(
  session: { id: string; userId: string },
  hostMessage: string,
  client = slackClient()
) {
  await safely('drift nudge', (c) => sendNow(c, session.userId, driftText(hostMessage, session.id)), client);
}

/** Summary saved: cancel the nudge and DM them their summary. */
export async function onSummarySaved(
  session: { id: string; userId: string; slotKey: string; plan: string | null },
  summary: string,
  client = slackClient()
) {
  await safely(
    'summary messages',
    async (c) => {
      await cancel(c, { sessionId: session.id, kind: 'SUMMARY_NUDGE' });
      await sendNow(c, session.userId, summaryText(session.slotKey, session.plan, summary));
    },
    client
  );
}
