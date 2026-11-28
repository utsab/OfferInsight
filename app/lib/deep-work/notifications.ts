/**
 * Deep Work Slack notifications. Every function here is best-effort: it logs and swallows
 * errors so a Slack outage never breaks joining, chatting or screen checks, and it does
 * nothing when SLACK_BOT_TOKEN isn't set.
 *
 * Messages:
 * - PRE_SESSION: 30 minutes before each slot (queued by the daily cron and on slot changes)
 * - NO_SHOW: 5 minutes after a slot starts, queued with PRE_SESSION, cancelled when they join
 * - SHARE_REMINDER: 5 minutes after joining, cancelled as soon as screen sharing starts
 * - drift nudge: sent right away when the 30-minute check finds them off their plan
 * - SUMMARY_NUDGE: 5 minutes after the session ends, cancelled when the summary is saved
 * - summary DM: their summary, sent when they save it
 */
import { Prisma } from '@prisma/client';
import { livekitConfig } from '@/app/lib/deep-work/livekit';
import { sessionSlotLabel, shareReminderMinutes } from '@/app/lib/deep-work/sessions';
import { getDeepWorkSlot, nextSlotStart } from '@/app/lib/deep-work/slots';
import { SlackClient, slackClient } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

export const PRE_SESSION_REMINDER_MINUTES = 30;
export const SUMMARY_NUDGE_MINUTES = 5;
export const NO_SHOW_NUDGE_MINUTES = 5;
/** The daily cron queues reminders this far ahead (a day plus slack for a late run). */
export const REMINDER_HORIZON_HOURS = 36;

type Kind = 'PRE_SESSION' | 'NO_SHOW' | 'SHARE_REMINDER' | 'SUMMARY_NUDGE';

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
    `Joining opens 10 minutes before: ${url}/dashboard`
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
    "You joined your Deep Work session but haven't shared your screen yet. " +
    `The app requires screen sharing for the first 30 minutes: ${url}/deep-work/${sessionId}`
  );
}

export function driftText(hostMessage: string, sessionId: string, url = appUrl()): string {
  return `Your 30-minute Deep Work check-in: ${hostMessage} You've got this, so jump back in: ${url}/deep-work/${sessionId}`;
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
 * Slot occurrences whose 30-minute reminder should be queued now: the reminder time is
 * still at least a minute away and the session starts within the horizon.
 */
export function upcomingReminderOccurrences(
  slotKeys: readonly string[],
  now = new Date(),
  horizonHours = REMINDER_HORIZON_HOURS
): { slotKey: string; start: Date; postAt: Date }[] {
  const horizon = now.getTime() + horizonHours * 3_600_000;
  const result: { slotKey: string; start: Date; postAt: Date }[] = [];
  for (const key of slotKeys) {
    const slot = getDeepWorkSlot(key);
    if (!slot) continue;
    // Start looking after the reminder window so a session about to start isn't picked.
    const start = nextSlotStart(slot, new Date(now.getTime() + (PRE_SESSION_REMINDER_MINUTES + 1) * 60_000));
    const postAt = new Date(start.getTime() - PRE_SESSION_REMINDER_MINUTES * 60_000);
    if (start.getTime() <= horizon && postAt.getTime() > now.getTime() + 60_000) {
      result.push({ slotKey: key, start, postAt });
    }
  }
  return result;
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
  const exists = await prisma.deepWorkSlackMessage.findUnique({
    where: { userId_kind_occurrenceStart: { userId: params.userId, kind: params.kind, occurrenceStart: params.occurrenceStart } },
  });
  if (exists) return;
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
 * upcoming slots, and cancel both for slots they dropped.
 */
export async function syncPreSessionReminders(userId: string, slotKeys: readonly string[], now = new Date(), client = slackClient()) {
  await safely(
    'pre-session reminders',
    async (c) => {
      await cancel(c, { userId, kind: { in: ['PRE_SESSION', 'NO_SHOW'] }, slotKey: { notIn: [...slotKeys] } });
      for (const occ of upcomingReminderOccurrences(slotKeys, now)) {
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
 * On join: cancel the "you haven't joined" nudge for this slot, and queue the share
 * reminder and the end-of-session summary nudge.
 */
export async function onSessionJoined(session: JoinedSession, client = slackClient()) {
  await safely(
    'join messages',
    async (c) => {
      await cancel(c, { userId: session.userId, kind: 'NO_SHOW', occurrenceStart: session.scheduledStart });
      if (livekitConfig()) {
        await queue(c, {
          userId: session.userId,
          kind: 'SHARE_REMINDER',
          slotKey: session.slotKey,
          occurrenceStart: session.scheduledStart,
          sessionId: session.id,
          text: shareReminderText(session.id),
          postAt: new Date(session.startedAt.getTime() + shareReminderMinutes() * 60_000),
        });
      }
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

export async function onScreenShareStarted(sessionId: string, client = slackClient()) {
  await safely('share reminder cancel', (c) => cancel(c, { sessionId, kind: 'SHARE_REMINDER' }), client);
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
