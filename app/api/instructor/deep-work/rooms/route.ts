import { NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { livekitConfig } from '@/app/lib/deep-work/livekit';
import { listLivePods, listRecentReports } from '@/app/lib/deep-work/rooms';

/** The instructor Rooms tab: live pods and recent student reports. */
export async function GET() {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const [pods, reports] = await Promise.all([listLivePods(), listRecentReports()]);
    return NextResponse.json({
      livekit: livekitConfig() !== null,
      canModerate: canInstructorMutateUserData(instructor),
      pods,
      reports,
    });
  } catch (error) {
    console.error('Error loading Deep Work rooms:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
