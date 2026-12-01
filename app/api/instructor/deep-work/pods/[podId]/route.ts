import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { podLog } from '@/app/lib/deep-work/rooms';

/** A pod's members and whole chat log, for instructors. */
export async function GET(_request: Request, context: { params: Promise<{ podId: string }> }) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { podId } = await context.params;
    const log = await podLog(podId);
    if (!log) return NextResponse.json({ error: 'Pod not found' }, { status: 404 });
    return NextResponse.json({ ...log, canModerate: canInstructorMutateUserData(instructor) });
  } catch (error) {
    console.error('Error loading pod chat log:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
