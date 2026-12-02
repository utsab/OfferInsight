import { NextRequest, NextResponse } from 'next/server';
import { findOwnSession, sessionPayload, studentIdForRequest } from '@/app/lib/deep-work/session-store';
import { prisma } from '@/db';

/**
 * Step 1 of the room: the student ticks "We checked in" with their partner. Allowed any
 * time while the session runs (the 10 minutes are a guide, not a rule). Opens step 2.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const { userId, status, error } = await studentIdForRequest(request);
    if (!userId) return NextResponse.json({ error }, { status });
    const { id } = await context.params;
    const session = await findOwnSession(id, userId);
    if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    if (session.status === 'COMPLETED') return NextResponse.json({ error: 'This session is finished.' }, { status: 409 });
    if (!session.checkInDoneAt) {
      await prisma.deepWorkSession.update({ where: { id }, data: { checkInDoneAt: new Date() } });
    }
    return NextResponse.json(await sessionPayload(id));
  } catch (error) {
    console.error('Error saving Deep Work check-in:', error);
    return NextResponse.json({ error: 'An error occurred' }, { status: 500 });
  }
}
