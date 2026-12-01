import { NextRequest, NextResponse } from 'next/server';
import { findOwnSession, studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { listPodMessages, postPodMessage, validatePodMessage } from '@/app/lib/deep-work/pod-chat';
import { prisma } from '@/db';

async function ownSessionWithPod(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { userId, status, error } = await studentIdForRequest(request);
  if (!userId) return { response: NextResponse.json({ error }, { status }) };
  const { id } = await context.params;
  const session = await findOwnSession(id, userId);
  if (!session) return { response: NextResponse.json({ error: 'Session not found' }, { status: 404 }) };
  // Removed from the pod by an instructor: no more pod chat this session.
  const pod = session.podId && !session.podRemovedAt
    ? await prisma.deepWorkPod.findUnique({ where: { id: session.podId }, select: { id: true, livekitRoom: true } })
    : null;
  return { userId, session, pod };
}

/** The pod chat so far (empty before pairing). */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const found = await ownSessionWithPod(request, context);
    if ('response' in found) return found.response;
    return NextResponse.json({ messages: found.pod ? await listPodMessages(found.pod.id) : [] });
  } catch (error) {
    console.error('Error loading pod chat:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}

/**
 * Send a pod chat message: body `{ content }`. Not locked by the screen-share rule. Allowed
 * until the student's session is completed.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const found = await ownSessionWithPod(request, context);
    if ('response' in found) return found.response;
    const { userId, session, pod } = found;
    if (!pod) return NextResponse.json({ error: "You haven't been paired with a partner yet." }, { status: 409 });
    if (session.status === 'COMPLETED') return NextResponse.json({ error: 'This session has ended.' }, { status: 409 });
    const body = await request.json().catch(() => ({}));
    const checked = validatePodMessage(body?.content);
    if ('error' in checked) return NextResponse.json({ error: checked.error }, { status: 400 });
    const message = await postPodMessage({
      podId: pod.id,
      room: pod.livekitRoom,
      sessionId: session.id,
      userId,
      content: checked.content,
    });
    return NextResponse.json({ message });
  } catch (error) {
    console.error('Error sending pod chat message:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
