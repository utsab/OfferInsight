import { NextRequest, NextResponse } from 'next/server';
import { matchSlackUser } from '@/app/lib/deep-work/notifications';
import { studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { slackConfigured } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function payload(userId: string, matched?: boolean | null) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, slackEmail: true, slackUserId: true },
  });
  return {
    signInEmail: user.email,
    slackEmail: user.slackEmail,
    slackConfigured: slackConfigured(),
    /** true found in Slack, false not found, null unknown (Slack off, or not looked up yet) */
    matched: matched !== undefined ? matched : user.slackUserId ? true : null,
  };
}

/** The student's Slack email setting for Deep Work reminders. */
export async function GET(request: NextRequest) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    return NextResponse.json(await payload(userId));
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
    const raw = body?.slackEmail;
    if (typeof raw !== 'string' || raw.length > 254) {
      return NextResponse.json({ error: 'slackEmail must be a string.' }, { status: 400 });
    }
    const slackEmail = raw.trim().toLowerCase() || null;
    if (slackEmail && !EMAIL.test(slackEmail)) {
      return NextResponse.json({ error: 'That doesn’t look like an email address.' }, { status: 400 });
    }
    // Forget the old Slack match so the next message looks them up with the new email.
    await prisma.user.update({ where: { id: userId }, data: { slackEmail, slackUserId: null } });
    const matched = await matchSlackUser(userId);
    return NextResponse.json(await payload(userId, matched));
  } catch (error) {
    console.error('Error saving Slack settings:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
