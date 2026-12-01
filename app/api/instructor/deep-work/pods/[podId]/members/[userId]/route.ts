import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { muteMember, removeMember } from '@/app/lib/deep-work/rooms';

/**
 * An instructor acts on a student in a pod: body `{ action: 'mute' }` mutes their mic,
 * `{ action: 'remove' }` takes them out of the pod (they finish solo). Read-only instructors can't.
 */
export async function POST(request: Request, context: { params: Promise<{ podId: string; userId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!canInstructorMutateUserData(instructor)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const { podId, userId } = await context.params;
    const body = (await request.json().catch(() => ({}))) as { action?: unknown };
    if (body.action === 'mute') {
      const result = await muteMember(podId, userId);
      if (result === 'muted') return NextResponse.json({ ok: true });
      if (result === 'not_found') return NextResponse.json({ error: 'Pod not found' }, { status: 404 });
      const error = result === 'mic_off' ? "Their mic is already off." : "They aren't connected right now.";
      return NextResponse.json({ error }, { status: 409 });
    }
    if (body.action === 'remove') {
      if (!(await removeMember(podId, userId, instructor.username))) {
        return NextResponse.json({ error: 'That student is not in this pod.' }, { status: 404 });
      }
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (error) {
    console.error('Error acting on a pod member:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
