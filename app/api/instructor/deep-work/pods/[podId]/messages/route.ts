import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { postInstructorPodMessage, validatePodMessage } from '@/app/lib/deep-work/pod-chat';
import { instructorDisplayName } from '@/app/lib/deep-work/pod-chat-shared';
import { prisma } from '@/db';

/**
 * An instructor who dropped in writes to the pod chat: body `{ content }`. Students see it
 * labelled with the instructor's name. Any instructor can, like talking on the mic.
 */
export async function POST(request: Request, context: { params: Promise<{ podId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { podId } = await context.params;
    const body = (await request.json().catch(() => ({}))) as { content?: unknown };
    const checked = validatePodMessage(body.content);
    if ('error' in checked) return NextResponse.json({ error: checked.error }, { status: 400 });
    const pod = await prisma.deepWorkPod.findUnique({ where: { id: podId }, select: { id: true, livekitRoom: true } });
    if (!pod) return NextResponse.json({ error: 'Pod not found' }, { status: 404 });
    const message = await postInstructorPodMessage({
      podId: pod.id,
      room: pod.livekitRoom,
      instructorId: instructor.id,
      name: instructorDisplayName(instructor.displayName),
      content: checked.content,
    });
    return NextResponse.json({ message });
  } catch (error) {
    console.error('Error sending instructor pod message:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
