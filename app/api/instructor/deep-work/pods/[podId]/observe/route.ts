import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { createObserverToken, livekitConfig } from '@/app/lib/deep-work/livekit';
import { instructorDisplayName } from '@/app/lib/deep-work/pod-chat-shared';
import { prisma } from '@/db';

/**
 * Drop in on a pod: a LiveKit token that joins its room as a visible "Instructor". Students
 * see that an instructor is there and hear them if they unmute. Any instructor, including
 * read-only ones, can drop in.
 */
export async function POST(_request: Request, context: { params: Promise<{ podId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const config = livekitConfig();
    if (!config) return NextResponse.json({ error: 'LiveKit is not set up.' }, { status: 503 });
    const { podId } = await context.params;
    const pod = await prisma.deepWorkPod.findUnique({ where: { id: podId }, select: { livekitRoom: true } });
    if (!pod) return NextResponse.json({ error: 'Pod not found' }, { status: 404 });
    const name = instructorDisplayName(instructor.displayName);
    const token = await createObserverToken(config, { room: pod.livekitRoom, instructorId: instructor.id, name });
    return NextResponse.json({ token, url: config.url, room: pod.livekitRoom });
  } catch (error) {
    console.error('Error creating instructor drop-in token:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
