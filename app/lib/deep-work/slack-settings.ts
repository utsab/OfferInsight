import { matchSlackUser } from '@/app/lib/deep-work/notifications';
import { slackConfigured } from '@/app/lib/deep-work/slack';
import { prisma } from '@/db';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type SlackSettings = {
  signInEmail: string | null;
  slackEmail: string | null;
  slackConfigured: boolean;
  /** true found in Slack, false not found, null unknown (Slack off, or not looked up yet) */
  matched: boolean | null;
};

export async function slackSettings(userId: string, matched?: boolean | null): Promise<SlackSettings> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, slackEmail: true, slackUserId: true },
  });
  return {
    signInEmail: user.email,
    slackEmail: user.slackEmail,
    slackConfigured: slackConfigured(),
    matched: matched !== undefined ? matched : user.slackUserId ? true : null,
  };
}

/**
 * Set or clear (empty string) the student's Slack email. Forgets the old Slack match and
 * looks them up again. Used by the student's Account page and by instructors.
 */
export async function saveSlackEmail(
  userId: string,
  raw: unknown
): Promise<{ error: string } | { settings: SlackSettings }> {
  if (typeof raw !== 'string' || raw.length > 254) return { error: 'slackEmail must be a string.' };
  const slackEmail = raw.trim().toLowerCase() || null;
  if (slackEmail && !EMAIL.test(slackEmail)) return { error: 'That doesn’t look like an email address.' };
  await prisma.user.update({ where: { id: userId }, data: { slackEmail, slackUserId: null } });
  const matched = await matchSlackUser(userId);
  return { settings: await slackSettings(userId, matched) };
}
