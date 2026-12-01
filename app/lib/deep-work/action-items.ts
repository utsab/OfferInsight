/**
 * Monthly action items: the student's tasks from the two newest entries of their 1:1 notes.
 * When the notes change, one Claude call turns the entries into a task list (keeping the ids of
 * tasks that didn't change) and checks the last 60 days of Deep Work plans and summaries to mark
 * tasks the student already worked on. During sessions the AI host marks tasks attempted as the
 * student plans or reports work on them.
 */
import Anthropic from '@anthropic-ai/sdk';
import { DEEP_WORK_AI_MODEL, anthropicClient } from '@/app/lib/deep-work/ai-host';
import {
  ATTEMPT_LOOKBACK_DAYS,
  NOTES_STALE_HOURS,
  NotesEntry,
  NotesFetchError,
  entriesHash,
  fetchNotesText,
  newestEntries,
} from '@/app/lib/deep-work/mentoring-notes';
import { prisma } from '@/db';

const MAX_ITEMS = 12;

const SYSTEM_PROMPT = `You read a mentor's notes from monthly 1:1 meetings with a student in OfferInsight, a program that helps students land software engineering jobs through job applications, networking, open source contributions and interview prep. You get the two newest notes entries, the student's current action item list (may be empty), and the plans and summaries of the student's recent Deep Work sessions.

1. List the concrete tasks the student should do, from both entries. A task is something the student can work on in a session and point to as done or attempted, e.g. "Watch the video on finding a new issue to work on" or "Explore the project's Discord to see if the community is active".
   Leave out: things the mentor will do ("Utsab will send..."), general feedback or habits ("attend sessions more consistently", "share your screen", "update your board monthly"), background discussion, and personal details.
   Write each task as one short imperative sentence (under 150 characters) in plain words, keeping links' meaning but not the URLs. At most ${MAX_ITEMS} tasks, newest entry's tasks first. If both entries ask for the same thing, list it once under the newer entry.
2. Reuse ids: when a task is the same as one in the current list (even if worded a bit differently), put that item's id in "existing_id". Otherwise use "".
3. Attempts: when a session's plan or summary shows the student worked on a task (planned it or reported doing it), put that session's id in "attempted_session_id" and a short "attempted_note" (under 120 characters, e.g. "Nov 28 summary: watched the video and shortlisted two issues"). Otherwise use "" for both. Only use sessions listed in the input.

Answer in JSON.`;

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          entry: { type: 'integer', description: '1 = newest entry, 2 = the one before' },
          existing_id: { type: 'string' },
          attempted_session_id: { type: 'string' },
          attempted_note: { type: 'string' },
        },
        required: ['text', 'entry', 'existing_id', 'attempted_session_id', 'attempted_note'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
} as const;

export type ExtractionInput = {
  entries: NotesEntry[];
  existing: { id: string; text: string }[];
  sessions: { id: string; date: Date; plan: string | null; summary: string | null }[];
};

export type ExtractedItem = {
  text: string;
  sourceMeetingDate: Date;
  existingId: string | null;
  attemptedSessionId: string | null;
  attemptedNote: string | null;
};

const dateLabel = (d: Date) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(d);

export function buildExtractionRequest(input: ExtractionInput): Anthropic.Beta.MessageCreateParamsNonStreaming {
  const entries = input.entries
    .map((e, i) => `<entry number="${i + 1}" date="${dateLabel(e.date)}">\n${e.body}\n</entry>`)
    .join('\n\n');
  const existing = input.existing.length
    ? input.existing.map((i) => `- id ${i.id}: ${i.text}`).join('\n')
    : '(none)';
  const sessions = input.sessions.length
    ? input.sessions
        .map((s) => `- session ${s.id} (${dateLabel(s.date)}): plan: ${s.plan ?? '(none)'} | summary: ${s.summary ?? '(none)'}`)
        .join('\n')
    : '(none)';
  return {
    model: DEEP_WORK_AI_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM_PROMPT,
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
    },
    messages: [
      {
        role: 'user',
        content: `<notes>\n${entries}\n</notes>\n\n<current_action_items>\n${existing}\n</current_action_items>\n\n<recent_sessions>\n${sessions}\n</recent_sessions>`,
      },
    ],
  };
}

/** Reads Claude's answer. Throws when it is unusable, so the old list stays and the next sync retries. */
export function parseExtractionResponse(
  response: Pick<Anthropic.Beta.BetaMessage, 'content' | 'stop_reason'>,
  input: ExtractionInput
): ExtractedItem[] {
  if (response.stop_reason === 'refusal') throw new Error('Claude declined to read the notes');
  const text = response.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const parsed = JSON.parse(text) as { items?: unknown };
  if (!Array.isArray(parsed.items)) throw new Error('missing items');
  const existingIds = new Set(input.existing.map((i) => i.id));
  const sessionIds = new Set(input.sessions.map((s) => s.id));
  const used = new Set<string>();
  const clean = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const items: ExtractedItem[] = [];
  for (const raw of parsed.items as Record<string, unknown>[]) {
    const itemText = clean(raw?.text, 300);
    if (!itemText) continue;
    const entryIndex = raw.entry === 2 && input.entries.length > 1 ? 1 : 0;
    let existingId = clean(raw.existing_id, 100);
    if (existingId && (!existingIds.has(existingId) || used.has(existingId))) existingId = null;
    if (existingId) used.add(existingId);
    let attemptedSessionId = clean(raw.attempted_session_id, 100);
    if (attemptedSessionId && !sessionIds.has(attemptedSessionId)) attemptedSessionId = null;
    items.push({
      text: itemText,
      sourceMeetingDate: input.entries[entryIndex].date,
      existingId,
      attemptedSessionId,
      attemptedNote: attemptedSessionId ? clean(raw.attempted_note, 200) : null,
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

export async function extractActionItems(input: ExtractionInput, api: Anthropic = anthropicClient()) {
  const response = await api.beta.messages.create(buildExtractionRequest(input));
  return parseExtractionResponse(response, input);
}

export type SyncResult =
  | { status: 'no-link' }
  | { status: 'error'; error: string }
  | { status: 'unchanged' }
  | { status: 'updated'; itemCount: number };

/**
 * Re-read a student's notes doc. Claude runs only when the two newest entries changed since the
 * last extraction (or the link changed, which clears the hash).
 */
export async function syncMentoringNotes(
  userId: string,
  deps: { now?: Date; fetchImpl?: typeof fetch; api?: Anthropic } = {}
): Promise<SyncResult> {
  const now = deps.now ?? new Date();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { mentoringNotesUrl: true, mentoringNotesHash: true },
  });
  if (!user?.mentoringNotesUrl) return { status: 'no-link' };
  const url = user.mentoringNotesUrl;
  const fail = async (error: string): Promise<SyncResult> => {
    // Only record the error if the link wasn't changed meanwhile.
    await prisma.user.updateMany({
      where: { id: userId, mentoringNotesUrl: url },
      data: { mentoringNotesSyncedAt: now, mentoringNotesError: error },
    });
    return { status: 'error', error };
  };

  let entries: NotesEntry[];
  try {
    entries = newestEntries(await fetchNotesText(url, deps.fetchImpl), now);
  } catch (err) {
    if (err instanceof NotesFetchError) return fail(err.message);
    throw err;
  }
  if (entries.length === 0) {
    return fail('No dated entries found. Each entry should start with a line holding just its date, like "Nov 17, 2026".');
  }

  const hash = entriesHash(entries);
  if (hash === user.mentoringNotesHash) {
    await prisma.user.updateMany({
      where: { id: userId, mentoringNotesUrl: url },
      data: { mentoringNotesSyncedAt: now, mentoringNotesError: null },
    });
    return { status: 'unchanged' };
  }

  const since = new Date(now.getTime() - ATTEMPT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const [existing, sessions] = await Promise.all([
    prisma.monthlyActionItem.findMany({
      where: { userId, active: true },
      orderBy: { position: 'asc' },
      select: { id: true, text: true, attemptedAt: true },
    }),
    prisma.deepWorkSession.findMany({
      where: { userId, scheduledStart: { gte: since }, OR: [{ plan: { not: null } }, { summary: { not: null } }] },
      orderBy: { scheduledStart: 'asc' },
      select: { id: true, scheduledStart: true, plan: true, summary: true },
    }),
  ]);
  const input: ExtractionInput = {
    entries,
    existing: existing.map(({ id, text }) => ({ id, text })),
    sessions: sessions.map((s) => ({ id: s.id, date: s.scheduledStart, plan: s.plan, summary: s.summary })),
  };

  let items: ExtractedItem[];
  try {
    items = await extractActionItems(input, deps.api);
  } catch (err) {
    console.error('Action item extraction failed:', err);
    return fail("The notes were read, but the AI couldn't pull out action items. Try Refresh in a minute.");
  }

  const attemptedBefore = new Map(existing.map((i) => [i.id, i.attemptedAt]));
  const sessionDate = new Map(sessions.map((s) => [s.id, s.scheduledStart]));
  const keptIds = new Set(items.flatMap((i) => (i.existingId ? [i.existingId] : [])));
  const attemptFields = (item: ExtractedItem) =>
    item.attemptedSessionId
      ? {
          attemptedAt: sessionDate.get(item.attemptedSessionId) ?? now,
          attemptedSessionId: item.attemptedSessionId,
          attemptedNote: item.attemptedNote,
        }
      : {};

  await prisma.$transaction([
    prisma.monthlyActionItem.updateMany({
      where: { userId, active: true, id: { notIn: [...keptIds] } },
      data: { active: false },
    }),
    ...items.map((item, position) =>
      item.existingId
        ? prisma.monthlyActionItem.update({
            where: { id: item.existingId },
            data: {
              text: item.text,
              sourceMeetingDate: item.sourceMeetingDate,
              position,
              // Never un-mark an attempt; only fill one in.
              ...(attemptedBefore.get(item.existingId) ? {} : attemptFields(item)),
            },
          })
        : prisma.monthlyActionItem.create({
            data: { userId, text: item.text, sourceMeetingDate: item.sourceMeetingDate, position, ...attemptFields(item) },
          })
    ),
    prisma.user.updateMany({
      where: { id: userId, mentoringNotesUrl: url },
      data: { mentoringNotesSyncedAt: now, mentoringNotesHash: hash, mentoringNotesError: null },
    }),
  ]);
  return { status: 'updated', itemCount: items.length };
}

/** True when the doc should be re-read at join. */
export function notesSyncDue(user: { mentoringNotesUrl: string | null; mentoringNotesSyncedAt: Date | null }, now: Date) {
  if (!user.mentoringNotesUrl) return false;
  if (!user.mentoringNotesSyncedAt) return true;
  return now.getTime() - user.mentoringNotesSyncedAt.getTime() > NOTES_STALE_HOURS * 60 * 60 * 1000;
}

export type HostActionItem = { id: string; text: string; attempted: boolean };

/** The student's current action items, in notes order, for the AI host and the opener. */
export async function actionItemsForHost(userId: string): Promise<HostActionItem[]> {
  const items = await prisma.monthlyActionItem.findMany({
    where: { userId, active: true },
    orderBy: { position: 'asc' },
    select: { id: true, text: true, attemptedAt: true },
  });
  return items.map((i) => ({ id: i.id, text: i.text, attempted: i.attemptedAt !== null }));
}

/** Mark items attempted by this session (only ones not attempted yet). */
export async function markItemsAttempted(params: {
  userId: string;
  sessionId: string;
  itemIds: string[];
  note: string;
  now?: Date;
}) {
  if (params.itemIds.length === 0) return;
  await prisma.monthlyActionItem.updateMany({
    where: { userId: params.userId, id: { in: params.itemIds }, attemptedAt: null },
    data: { attemptedAt: params.now ?? new Date(), attemptedSessionId: params.sessionId, attemptedNote: params.note.slice(0, 200) },
  });
}
