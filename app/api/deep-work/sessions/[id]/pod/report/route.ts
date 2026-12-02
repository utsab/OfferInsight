import { NextRequest, NextResponse } from 'next/server';
import { findOwnSession, studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { savePodReport } from '@/app/lib/deep-work/pod-chat';
import { sessionSlotLabel } from '@/app/lib/deep-work/sessions';
import { prisma } from '@/db';

const MAX_REASON_CHARS = 1000;

/**
 * Report a partner, or one of their pod chat messages. Body:
 * `{ reportedIdentity, messageId?, reason? }`. Saves a DeepWorkReport and alerts
 * instructors on Slack (DEEP_WORK_REPORTS_SLACK_CHANNEL).
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const { id } = await context.params;
    const session = await findOwnSession(id, userId);
    if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    if (!session.podId) return NextResponse.json({ error: "You don't have a partner to report." }, { status: 409 });

    const body = await request.json().catch(() => ({}));
    const reportedIdentity = typeof body?.reportedIdentity === 'string' ? body.reportedIdentity : '';
    const messageId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : null;
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, MAX_REASON_CHARS) || null : null;
    if (!reportedIdentity || reportedIdentity === userId) {
      return NextResponse.json({ error: 'Choose a partner to report.' }, { status: 400 });
    }

    // Only someone in the same pod can be reported, and only their own messages.
    const partner = await prisma.deepWorkSession.findFirst({
      where: { podId: session.podId, userId: reportedIdentity },
      select: { id: true },
    });
    if (!partner) return NextResponse.json({ error: 'That person is not in your pod.' }, { status: 400 });
    let messageText: string | null = null;
    if (messageId) {
      const message = await prisma.deepWorkPodMessage.findUnique({
        where: { id: messageId },
        select: { podId: true, userId: true, content: true },
      });
      if (!message || message.podId !== session.podId || message.userId !== reportedIdentity) {
        return NextResponse.json({ error: 'Message not found.' }, { status: 400 });
      }
      messageText = message.content;
    }

    await savePodReport({
      podId: session.podId,
      reporterUserId: userId,
      reportedUserId: reportedIdentity,
      messageId,
      messageText,
      reason,
      slotLabel: sessionSlotLabel(session.slotKey),
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Error saving Deep Work report:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
