import { NextRequest, NextResponse } from 'next/server';
import { studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { saveSlackEmail, slackSettings } from '@/app/lib/deep-work/slack-settings';

/** The student's Slack email setting for Deep Work reminders. */
export async function GET(request: NextRequest) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    return NextResponse.json(await slackSettings(userId));
  } catch (error) {
    console.error('Error loading Slack settings:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}

/**
 * Set or clear the Slack email used when it differs from the sign-in email.
 * Body: `{ slackEmail: "me@school.edu" }`, or `{ slackEmail: "" }` to use the sign-in email.
 */
export async function PUT(request: NextRequest) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const body = await request.json().catch(() => null);
    const result = await saveSlackEmail(userId, body?.slackEmail);
    if ('error' in result) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json(result.settings);
  } catch (error) {
    console.error('Error saving Slack settings:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
