import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { removePodMessage } from '@/app/lib/deep-work/pod-chat';

/**
 * An instructor removes a pod chat message. Students then see "Message removed by an
 * instructor". Read-only instructors can't. The Rooms tab and pod chat logs call this.
 */
export async function DELETE(_request: Request, context: { params: Promise<{ messageId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!canInstructorMutateUserData(instructor)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { messageId } = await context.params;
    const removed = await removePodMessage(messageId, instructor.username);
    if (!removed) return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Error removing pod chat message:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
