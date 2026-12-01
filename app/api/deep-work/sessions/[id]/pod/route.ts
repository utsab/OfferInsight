import { NextRequest, NextResponse } from 'next/server';
import { findOwnSession, studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { ensurePod, podPayload } from '@/app/lib/deep-work/pods';
import { prisma } from '@/db';

/**
 * The student's pod (partner, LiveKit room, waiting state). The room page calls this every
 * 20 seconds, which is also what pairs students at the start and makes trios at 10 minutes.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const { id } = await context.params;
    if (!(await findOwnSession(id, userId))) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }
    await ensurePod(id);
    return NextResponse.json(await podPayload(id, userId));
  } catch (error) {
    console.error('Error loading Deep Work pod:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}

/** Body `{ noticeSeen: true }`: the student clicked "Got it" on the partner notice. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const { id } = await context.params;
    if (!(await findOwnSession(id, userId))) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }
    const body = await request.json().catch(() => ({}));
    if (body?.noticeSeen !== true) {
      return NextResponse.json({ error: 'Expected { noticeSeen: true }' }, { status: 400 });
    }
    await prisma.user.update({ where: { id: userId }, data: { podNoticeSeenAt: new Date() } });
    return NextResponse.json(await podPayload(id, userId));
  } catch (error) {
    console.error('Error saving Deep Work pod notice:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
