"use client"

import { CheckCircle2, Loader2, Lock, MonitorUp } from 'lucide-react';
import type { DeepWorkPodPayload } from '@/app/lib/deep-work/pods';
import { CHECK_IN_MINUTES, type StepState } from '@/app/lib/deep-work/sessions';

/**
 * One of the room's four steps. Locked: a greyed header saying when it opens. Done: a
 * one-line header with a check (its body stays open only with keepOpen). Current: open.
 */
export function StepCard({
  n,
  title,
  state,
  lockedNote,
  doneNote,
  keepOpen = false,
  grow = false,
  children,
}: {
  n: number;
  title: string;
  state: StepState;
  lockedNote: string;
  doneNote?: string | null;
  /** Keep the body open after the step is done (the AI host chat) */
  keepOpen?: boolean;
  /** Take the remaining height (the AI host chat) */
  grow?: boolean;
  children?: React.ReactNode;
}) {
  const open = state === 'current' || (state === 'done' && keepOpen);
  return (
    <section
      className={`bg-white border rounded-lg flex flex-col ${
        state === 'current' ? 'border-electric-blue shadow-sm' : 'border-gray-200'
      } ${open && grow ? 'flex-1 min-h-[320px]' : ''} ${state === 'locked' ? 'opacity-60' : ''}`}
      aria-label={`Step ${n}: ${title}`}
    >
      <div className={`flex items-center gap-2 px-4 py-2.5 ${open && children ? 'border-b border-gray-100' : ''}`}>
        {state === 'done' ? (
          <CheckCircle2 className="w-5 h-5 text-green-600 shrink-0" />
        ) : state === 'locked' ? (
          <Lock className="w-4 h-4 text-gray-400 shrink-0 mx-0.5" />
        ) : (
          <span className="w-5 h-5 rounded-full bg-electric-blue text-white text-xs font-bold flex items-center justify-center shrink-0">
            {n}
          </span>
        )}
        <h2 className="font-semibold text-gray-900 text-sm">
          Step {n}: {title}
        </h2>
        <span className="ml-auto text-xs text-gray-500 truncate">
          {state === 'locked' ? lockedNote : state === 'done' ? (doneNote ?? '') : ''}
        </span>
      </div>
      {open && children}
    </section>
  );
}

function minutesLeft(untilMs: number, now: number): number {
  return Math.max(0, Math.ceil((untilMs - now) / 60_000));
}

/** Step 1's body: check in with the partner for the first 10 minutes, then tick the box. */
export function CheckInStep({
  pod,
  scheduledStart,
  now,
  busy,
  error,
  onCheckIn,
}: {
  pod: DeepWorkPodPayload | null;
  scheduledStart: string;
  now: number;
  busy: boolean;
  error: string | null;
  onCheckIn: () => void;
}) {
  const start = Date.parse(scheduledStart);
  const until = start + CHECK_IN_MINUTES * 60_000;
  const paired = pod?.state === 'paired';
  const names = pod?.partners.filter((p) => p.active).map((p) => p.name) ?? [];
  let lead: string;
  if (now < start) lead = `You'll be paired with a partner when the session starts. Take the first ${CHECK_IN_MINUTES} minutes to check in with them.`;
  else if (paired && names.length) {
    lead = `Take the first ${CHECK_IN_MINUTES} minutes to say hi to ${names.join(' and ')} and share your goals for this session. Unmute, or use the pod chat.`;
  } else lead = 'No partner yet. You can check in when they arrive, or move on to your plan.';
  const left = minutesLeft(until, now);
  return (
    <div className="px-4 py-3 text-sm space-y-2">
      <p className="text-gray-700">{lead}</p>
      {now >= start && (
        <p className={left > 0 ? 'text-gray-500' : 'text-amber-700'}>
          {left > 0
            ? `${left} min left for check-in`
            : "Ten minutes are up. Tick the box when you're ready to plan."}
        </p>
      )}
      {error && <p className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-800">{error}</p>}
      <label className="flex items-center gap-2 font-semibold text-gray-900 cursor-pointer select-none">
        {busy ? (
          <Loader2 className="w-4 h-4 animate-spin text-electric-blue" />
        ) : (
          <input
            type="checkbox"
            checked={false}
            onChange={onCheckIn}
            className="w-4 h-4 rounded border-gray-300 text-electric-blue focus:ring-electric-blue"
          />
        )}
        {paired ? 'We checked in' : 'Move on to my plan'}
      </label>
    </div>
  );
}

/** Step 3's body: share your screen. */
export function ShareStep({
  sharing,
  busy,
  withPartner,
  onShare,
}: {
  sharing: boolean;
  busy: boolean;
  withPartner: boolean;
  onShare: () => void;
}) {
  return (
    <div className="px-4 py-3 text-sm space-y-2">
      <p className="text-gray-700">
        {withPartner
          ? 'Share your screen so your partner and the AI host can see your progress. The app requires screen sharing for your first 30 minutes of work.'
          : 'Share your screen so the AI host can see your progress. The app requires screen sharing for your first 30 minutes of work.'}
      </p>
      {!sharing && (
        <button
          type="button"
          onClick={onShare}
          disabled={busy}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <MonitorUp className="w-4 h-4" />}
          Share screen
        </button>
      )}
    </div>
  );
}

/** Step 4's body: the summary chat sits below this; plus an optional last check-in with the partner. */
export function SummaryStep({
  withPartner,
  done,
  summary,
}: {
  withPartner: boolean;
  done: boolean;
  summary: string | null;
}) {
  return (
    <div className="border-b border-gray-100 px-4 py-3 text-sm space-y-2">
      {done ? (
        <p>
          <span className="font-semibold text-gray-900">Your summary:</span>{' '}
          <span className="text-gray-700">{summary ?? 'Session finished.'}</span>
        </p>
      ) : (
        <p className="text-gray-700">Five minutes left. Tell your AI host below what you got done.</p>
      )}
      {withPartner && !done && (
        <p className="text-gray-600">Before you go, consider asking your partner how their session went.</p>
      )}
    </div>
  );
}
