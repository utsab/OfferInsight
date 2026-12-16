/**
 * The AI host of a Deep Work session: one Claude call per student message. The server
 * rebuilds the conversation from the database each time, so no AI process sits in the
 * LiveKit room. Claude answers in JSON so the server can save the plan and summary.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { DeepWorkMessageRole, DeepWorkPhase } from '@/app/lib/deep-work/sessions';
import { pacificClockTime } from '@/app/lib/deep-work/sessions';
import type { HostActionItem } from '@/app/lib/deep-work/action-items';

export const DEEP_WORK_AI_MODEL = 'claude-opus-5-5';

const SYSTEM_PROMPT = `You host Deep Work sessions for OfferInsight, a program that helps students land software engineering jobs. Students work on job applications, networking outreach, open source contributions, interview prep, and LeetCode. A session is 2 hours of focused, solo work; you are the accountability partner in a chat panel beside their screen share.

How you talk:
- Warm, direct, and brief: one to three short sentences. The student is here to work, not to chat with you.
- Plain text only, no markdown and no lists, except the "• " bullet lines a phase note may ask for.
- Never do the student's work for them in this chat (no writing their cover letters or solving their LeetCode problems). You can point them in a direction in a sentence.

Every request ends with a system note telling you the session's phase. Follow it.

Some students have action items from their monthly mentoring meeting; the phase note lists them by id when they do. Their mentor set these as the student's priorities.

You always answer with JSON: "reply" is the message the student sees. "plan" and "summary" are how you save things to the session record; use an empty string when you are not saving anything this turn. "action_item_ids" lists the ids of action items that the plan you are saving, or the summary you are saving, works on; use [] otherwise. "suggested_items" is true only on the turn where you suggest action items while still saving their proposed plan.`;

const PHASE_INSTRUCTIONS: Record<Exclude<DeepWorkPhase, 'done'>, string> = {
  planning:
    'Phase: PLANNING. You are waiting for the student\'s plan for this session. If their message gives a concrete plan (what they will do, ideally something they can finish in the time left), save a one or two sentence restatement of it in "plan", in their words where possible, and reply with a short go-ahead. If it is vague ("work on stuff"), ask one question to make it concrete and leave "plan" empty. Leave "summary" empty.',
  working:
    'Phase: WORKING. The student has a plan and is working. Answer briefly and nudge them back to it. If they clearly change their plan, save the new plan in "plan"; otherwise leave it empty. Leave "summary" empty.',
  summary:
    'Phase: SUMMARY. The session is ending and you asked how it went. If their message says what they got done (even "not much, I got stuck on X" counts), save a one to three sentence summary in "summary", comparing it with the plan when there was one, and reply with a short, specific closing line. If they did not answer the question, ask once more and leave "summary" empty. Leave "plan" empty.',
};

/** Added to the planning note when the student has open action items. */
const PLAN_CHECK_WITH_SUGGESTION =
  'Before saving a concrete plan, compare it with the open action items. If it works on one or more of them, save the plan and list their ids in "action_item_ids". If none of them supports the plan, still save a one or two sentence restatement of their plan in "plan", then warmly say their notes have open items they could work on instead, list one or two of them (the most doable in the time left) each on its own line starting with "• ", ask whether they want to switch or keep their plan, and set "suggested_items" to true. This is a suggestion, not a requirement; their plan is saved either way.';
const PLAN_CHECK_ALREADY_SUGGESTED =
  'You already suggested action items this session. Do not suggest them again: if the student keeps their own plan, leave "plan" empty (it is already saved) and give a short go-ahead. If they pick an action item, save that as the plan with its id in "action_item_ids".';

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    plan: { type: 'string' },
    summary: { type: 'string' },
    action_item_ids: { type: 'array', items: { type: 'string' } },
    suggested_items: { type: 'boolean' },
  },
  required: ['reply', 'plan', 'summary', 'action_item_ids', 'suggested_items'],
  additionalProperties: false,
} as const;

export type HostTurn = {
  reply: string;
  /** Set when this turn captured (or changed) the plan */
  plan: string | null;
  /** Set when this turn captured the end-of-session summary */
  summary: string | null;
  /** Action items (only ids from the context) the saved plan or summary works on */
  actionItemIds: string[];
  /** This turn suggested action items (their proposed plan is still saved) */
  suggestedItems: boolean;
};

export type HostContext = {
  phase: Exclude<DeepWorkPhase, 'done'>;
  studentName: string | null;
  sessionLabel: string;
  plan: string | null;
  scheduledEnd: Date;
  /** The student's monthly action items; empty when they have no notes linked */
  actionItems?: HostActionItem[];
  /** The host already suggested action items this session */
  itemsSuggested?: boolean;
  /** Full chat so far, oldest first, ending with the student's new message */
  history: { role: DeepWorkMessageRole; content: string }[];
  now?: Date;
};

const FALLBACK_REPLY =
  "Sorry, I couldn't come up with a reply just now. Keep going, and try me again in a minute.";

/** The per-turn system note: phase rules plus the facts that change between turns. */
export function phaseNote(ctx: HostContext): string {
  const now = ctx.now ?? new Date();
  const minutesLeft = Math.max(0, Math.round((ctx.scheduledEnd.getTime() - now.getTime()) / 60000));
  const facts = [
    `Student: ${ctx.studentName ?? 'unknown name'}.`,
    `Session: ${ctx.sessionLabel}, ends at ${pacificClockTime(ctx.scheduledEnd)} PT (${minutesLeft} minutes left).`,
    ctx.plan ? `Saved plan: "${ctx.plan}".` : 'No plan saved yet.',
  ];
  const items = ctx.actionItems ?? [];
  const open = items.filter((i) => !i.attempted);
  const done = items.filter((i) => i.attempted);
  const parts = [PHASE_INSTRUCTIONS[ctx.phase]];
  if (ctx.phase === 'planning' && open.length > 0) {
    parts.push(ctx.itemsSuggested ? PLAN_CHECK_ALREADY_SUGGESTED : PLAN_CHECK_WITH_SUGGESTION);
  } else if (ctx.phase === 'working' && items.length > 0) {
    parts.push('If you save a new plan, list the ids of any action items it works on in "action_item_ids".');
  } else if (ctx.phase === 'summary' && items.length > 0) {
    parts.push('When you save the summary, list the ids of any action items they worked on this session, finished or not, in "action_item_ids".');
  }
  parts.push(facts.join(' '));
  if (items.length > 0) {
    const list = (xs: HostActionItem[]) => (xs.length ? xs.map((i) => `- [${i.id}] ${i.text}`).join('\n') : '(none)');
    parts.push(
      `Action items from the student's latest mentoring notes.\nOpen:\n${list(open)}\nAlready worked on in earlier sessions:\n${list(done)}`
    );
  }
  return parts.join('\n\n');
}

/** The Messages API request body for one host turn. */
export function buildHostRequest(ctx: HostContext): Anthropic.Beta.MessageCreateParamsNonStreaming {
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    // The API needs a user turn first; the session's opening AI message follows it.
    { role: 'user', content: '(The student joined the Deep Work session.)' },
    ...ctx.history.map(
      (m): Anthropic.Beta.BetaMessageParam => ({
        role: m.role === 'AI' ? 'assistant' : 'user',
        content: m.content,
      })
    ),
    { role: 'system', content: phaseNote(ctx) },
  ];
  return {
    model: DEEP_WORK_AI_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM_PROMPT,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
    },
    messages,
  };
}

/** Reads Claude's JSON answer; anything unusable becomes a safe fallback reply. */
export function parseHostResponse(
  response: Pick<Anthropic.Beta.BetaMessage, 'content' | 'stop_reason'>,
  allowedIds?: Set<string>
): HostTurn {
  const fallback: HostTurn = { reply: FALLBACK_REPLY, plan: null, summary: null, actionItemIds: [], suggestedItems: false };
  if (response.stop_reason === 'refusal') return fallback;
  const text = response.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
  try {
    const parsed = JSON.parse(text) as {
      reply?: unknown;
      plan?: unknown;
      summary?: unknown;
      action_item_ids?: unknown;
      suggested_items?: unknown;
    };
    const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const reply = clean(parsed.reply);
    if (!reply) throw new Error('empty reply');
    const ids = Array.isArray(parsed.action_item_ids)
      ? [...new Set(parsed.action_item_ids.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim()))]
      : [];
    return {
      reply,
      plan: clean(parsed.plan),
      summary: clean(parsed.summary),
      actionItemIds: allowedIds ? ids.filter((id) => allowedIds.has(id)) : ids,
      suggestedItems: parsed.suggested_items === true,
    };
  } catch {
    return fallback;
  }
}

let defaultClient: Anthropic | null = null;
export function anthropicClient(): Anthropic {
  defaultClient ??= new Anthropic();
  return defaultClient;
}

export function anthropicConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

/** One host turn. Throws on API errors so the route can report them. */
export async function runHostTurn(ctx: HostContext, api: Anthropic = anthropicClient()): Promise<HostTurn> {
  const response = await api.beta.messages.create(buildHostRequest(ctx));
  return parseHostResponse(response, new Set((ctx.actionItems ?? []).map((i) => i.id)));
}
