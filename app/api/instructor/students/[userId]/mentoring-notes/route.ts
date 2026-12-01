import { NextRequest, NextResponse } from 'next/server';
import { getInstructorSession } from '@/app/lib/instructor-auth';
import { canInstructorMutateUserData } from '@/app/lib/instructor-permissions';
import { syncMentoringNotes } from '@/app/lib/deep-work/action-items';
import { parseGoogleDocId, type MentoringNotesView } from '@/app/lib/deep-work/mentoring-notes';
import { prisma } from '@/db';

type Params = { params: Promise<{ userId: string }> };

async function notesView(userId: string): Promise<MentoringNotesView | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { mentoringNotesUrl: true, mentoringNotesSyncedAt: true, mentoringNotesError: true },
  });
  if (!user) return null;
  const items = await prisma.monthlyActionItem.findMany({
    where: { userId, active: true },
    orderBy: { position: 'asc' },
    select: { id: true, text: true, sourceMeetingDate: true, attemptedAt: true, attemptedNote: true },
  });
  return {
    url: user.mentoringNotesUrl,
    syncedAt: user.mentoringNotesSyncedAt?.toISOString() ?? null,
    error: user.mentoringNotesError,
    items: items.map((i) => ({
      id: i.id,
      text: i.text,
      sourceMeetingDate: i.sourceMeetingDate.toISOString(),
      attemptedAt: i.attemptedAt?.toISOString() ?? null,
      attemptedNote: i.attemptedNote,
    })),
  };
}

/** One student's notes link and monthly action items, for the instructor Users tab. */
export async function GET(_request: NextRequest, context: Params) {
  try {
    if (!(await getInstructorSession())) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { userId } = await context.params;
    const view = await notesView(userId);
    if (!view) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    return NextResponse.json(view);
  } catch (error) {
    console.error('Error fetching mentoring notes:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** Save (or clear, with an empty url) the notes doc link, then read it. Body: `{ url }`. */
export async function PUT(request: NextRequest, context: Params) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!canInstructorMutateUserData(instructor)) {
      return NextResponse.json({ error: 'Read-only instructors cannot change notes links' }, { status: 403 });
    }
    const { userId } = await context.params;
    const body = await request.json().catch(() => null);
    const raw = typeof body?.url === 'string' ? body.url.trim() : null;
    if (raw === null) return NextResponse.json({ error: 'Send { url }' }, { status: 400 });
    if (raw && !parseGoogleDocId(raw)) {
      return NextResponse.json({ error: 'Paste a Google Docs link (https://docs.google.com/document/d/...).' }, { status: 400 });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { mentoringNotesUrl: true } });
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    const url = raw || null;
    if (url !== user.mentoringNotesUrl) {
      // A new doc means new action items: drop the old list from view and force a fresh extraction.
      await prisma.$transaction([
        prisma.user.update({
          where: { id: userId },
          data: { mentoringNotesUrl: url, mentoringNotesHash: null, mentoringNotesSyncedAt: null, mentoringNotesError: null },
        }),
        prisma.monthlyActionItem.updateMany({ where: { userId, active: true }, data: { active: false } }),
      ]);
    }
    if (url) await syncMentoringNotes(userId);
    return NextResponse.json(await notesView(userId));
  } catch (error) {
    console.error('Error saving mentoring notes link:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** Re-read the notes doc now (the Refresh button). */
export async function POST(_request: NextRequest, context: Params) {
  try {
    const instructor = await getInstructorSession();
    if (!instructor) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!canInstructorMutateUserData(instructor)) {
      return NextResponse.json({ error: 'Read-only instructors cannot refresh notes' }, { status: 403 });
    }
    const { userId } = await context.params;
    const result = await syncMentoringNotes(userId);
    if (result.status === 'no-link') {
      return NextResponse.json({ error: 'No notes link saved for this student.' }, { status: 400 });
    }
    return NextResponse.json(await notesView(userId));
  } catch (error) {
    console.error('Error refreshing mentoring notes:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
