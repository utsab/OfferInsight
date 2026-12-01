/**
 * Pod chat: text messages between partners in a pod, separate from the private AI host
 * chat. Messages go through our API (so they're saved, and instructors can read and
 * remove them), then the server pushes them into the pod's LiveKit room. Students' tokens
 * can't publish data, so nobody can send a message that skips the server.
 */
import { DataPacket_Kind, RoomServiceClient } from 'livekit-server-sdk';
import { livekitConfig, type LivekitConfig } from '@/app/lib/deep-work/livekit';
import { firstName } from '@/app/lib/deep-work/sessions';
import { slackClient } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

import {
  MAX_POD_MESSAGE_CHARS,
  OBSERVER_IDENTITY_PREFIX,
  POD_CHAT_TOPIC,
  type PodChatEvent,
  type PodChatMessageView,
} from '@/app/lib/deep-work/pod-chat-shared';

export { MAX_POD_MESSAGE_CHARS, POD_CHAT_TOPIC, type PodChatEvent, type PodChatMessageView };

/** How many recent messages the room page loads. */
export const POD_CHAT_HISTORY = 200;

type MessageRow = {
  id: string;
  userId: string;
  authorName?: string | null;
  content: string;
  createdAt: Date;
  deletedAt: Date | null;
};

export function toPodMessageView(row: MessageRow, authorName: string | null | undefined): PodChatMessageView {
  const removed = row.deletedAt !== null;
  return {
    id: row.id,
    authorIdentity: row.userId,
    authorName: row.authorName ?? firstName(authorName) ?? 'Partner',
    content: removed ? null : row.content,
    removed,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Trimmed message text, or an error to show the student. */
export function validatePodMessage(content: unknown): { content: string } | { error: string } {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) return { error: 'Message is empty.' };
  if (text.length > MAX_POD_MESSAGE_CHARS) {
    return { error: `Messages can be at most ${MAX_POD_MESSAGE_CHARS} characters.` };
  }
  return { content: text };
}

/** LiveKit's server API lives at the https address of the same host as the wss URL. */
export function livekitApiHost(url: string): string {
  return url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

/** Push an event into the pod's room. Best-effort: the page also reloads chat every 20 seconds. */
export async function pushPodChatEvent(
  room: string,
  event: PodChatEvent,
  config: LivekitConfig | null = livekitConfig()
): Promise<void> {
  if (!config) return;
  try {
    const client = new RoomServiceClient(livekitApiHost(config.url), config.apiKey, config.apiSecret);
    await client.sendData(room, new TextEncoder().encode(JSON.stringify(event)), DataPacket_Kind.RELIABLE, {
      topic: POD_CHAT_TOPIC,
    });
  } catch (error) {
    console.error('Pod chat push to LiveKit failed:', error);
  }
}

async function namesFor(userIds: string[]): Promise<Map<string, string | null>> {
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(userIds)] } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

/** The pod's most recent messages, oldest first. */
export async function listPodMessages(podId: string): Promise<PodChatMessageView[]> {
  const rows = await prisma.deepWorkPodMessage.findMany({
    where: { podId },
    orderBy: { createdAt: 'desc' },
    take: POD_CHAT_HISTORY,
  });
  const names = await namesFor(rows.map((r) => r.userId));
  return rows.reverse().map((r) => toPodMessageView(r, names.get(r.userId)));
}

/** Save a message from a student in the pod and push it to their partners. */
export async function postPodMessage(params: {
  podId: string;
  room: string;
  sessionId: string;
  userId: string;
  content: string;
}): Promise<PodChatMessageView> {
  const row = await prisma.deepWorkPodMessage.create({
    data: { podId: params.podId, sessionId: params.sessionId, userId: params.userId, content: params.content },
  });
  const user = await prisma.user.findUnique({ where: { id: params.userId }, select: { name: true } });
  const message = toPodMessageView(row, user?.name);
  await pushPodChatEvent(params.room, { type: 'message', podId: params.podId, message });
  return message;
}

/** An instructor who dropped in writes to the pod. Students see it labelled as an instructor. */
export async function postInstructorPodMessage(params: {
  podId: string;
  room: string;
  instructorId: string;
  name: string;
  content: string;
}): Promise<PodChatMessageView> {
  const row = await prisma.deepWorkPodMessage.create({
    data: {
      podId: params.podId,
      userId: `${OBSERVER_IDENTITY_PREFIX}${params.instructorId}`,
      authorName: params.name,
      content: params.content,
    },
  });
  const message = toPodMessageView(row, null);
  await pushPodChatEvent(params.room, { type: 'message', podId: params.podId, message });
  return message;
}

/** An instructor removes a message; partners see "Message removed by an instructor". */
export async function removePodMessage(messageId: string, instructorUsername: string): Promise<boolean> {
  const row = await prisma.deepWorkPodMessage.findUnique({
    where: { id: messageId },
    select: { id: true, podId: true, deletedAt: true, pod: { select: { livekitRoom: true } } },
  });
  if (!row) return false;
  if (!row.deletedAt) {
    await prisma.deepWorkPodMessage.update({
      where: { id: messageId },
      data: { deletedAt: new Date(), deletedBy: instructorUsername },
    });
  }
  await pushPodChatEvent(row.pod.livekitRoom, { type: 'removed', podId: row.podId, messageId });
  return true;
}

/** Slack channel (or member id, for a DM) that gets report alerts. */
export function reportsSlackChannel(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.DEEP_WORK_REPORTS_SLACK_CHANNEL?.trim() || null;
}

/** The Slack alert text for a report. */
export function reportAlertText(params: {
  reporterName: string | null;
  reportedName: string | null;
  slotLabel: string;
  message: string | null;
  reason: string | null;
}): string {
  const lines = [
    `:triangular_flag_on_post: Deep Work report: ${params.reporterName ?? 'A student'} reported ${params.reportedName ?? 'their partner'} (${params.slotLabel}).`,
  ];
  if (params.message !== null) lines.push(`Reported message: "${params.message}"`);
  if (params.reason) lines.push(`Reason: ${params.reason}`);
  lines.push('Review it in the instructor dashboard.');
  return lines.join('\n');
}

/** Save a report and alert instructors on Slack (best-effort). */
export async function savePodReport(params: {
  podId: string;
  reporterUserId: string;
  reportedUserId: string;
  messageId: string | null;
  messageText: string | null;
  reason: string | null;
  slotLabel: string;
}): Promise<{ id: string; slackSent: boolean }> {
  const report = await prisma.deepWorkReport.create({
    data: {
      podId: params.podId,
      reporterUserId: params.reporterUserId,
      reportedUserId: params.reportedUserId,
      messageId: params.messageId,
      reason: params.reason,
    },
  });
  const slack = slackClient();
  const channel = reportsSlackChannel();
  if (!slack || !channel) return { id: report.id, slackSent: false };
  try {
    const names = await namesFor([params.reporterUserId, params.reportedUserId]);
    // A member id (U… or W…) means a DM to that instructor.
    const target = /^[UW][A-Z0-9]+$/.test(channel) ? await slack.openDm(channel) : channel;
    await slack.postMessage(
      target,
      reportAlertText({
        reporterName: names.get(params.reporterUserId) ?? null,
        reportedName: names.get(params.reportedUserId) ?? null,
        slotLabel: params.slotLabel,
        message: params.messageText,
        reason: params.reason,
      })
    );
    await prisma.deepWorkReport.update({ where: { id: report.id }, data: { slackSentAt: new Date() } });
    return { id: report.id, slackSent: true };
  } catch (error) {
    console.error('Deep Work report Slack alert failed:', error);
    return { id: report.id, slackSent: false };
  }
}
