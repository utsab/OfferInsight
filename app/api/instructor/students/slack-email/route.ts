import { NextRequest, NextResponse } from 'next/server';
import { saveSlackEmail } from '@/app/lib/deep-work/slack-settings';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { prisma } from '@/db';

/**
 * An instructor sets (or clears, with "") the Slack email Deep Work reminders use for a
 * student whose Slack account has a different email. Body: `{ userId, slackEmail }`.
 * Read-only instructors can't change it.
 */
export async function PUT(request: NextRequest) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!canInstructorMutateUserData(instructor)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const body = await request.json().catch(() => null);
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const exists = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!exists) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    const result = await saveSlackEmail(userId, body?.slackEmail);
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json(result.settings);
  } catch (error) {
    console.error('Error saving student Slack email:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
