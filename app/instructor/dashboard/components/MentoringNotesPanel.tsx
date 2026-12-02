"use client"

import { useEffect, useState } from 'react';
import { CheckCircle2, Circle, ExternalLink, RefreshCw } from 'lucide-react';
import type { MentoringNotesView } from '@/app/lib/deep-work/mentoring-notes';

const shortDate = (iso: string, utc = false) =>
  new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) }).format(
    new Date(iso)
  );

const syncedLabel = (iso: string) =>
  new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(
    new Date(iso)
  );

/**
 * The student's monthly notes doc link and the action items the AI pulled from its two newest
 * entries, with a check for each item a Deep Work session worked on. Instructor-only.
 */
export default function MentoringNotesPanel({ userId }: { userId: string }) {
  const [data, setData] = useState<MentoringNotesView | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<'save' | 'refresh' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/instructor/students/${userId}/mentoring-notes`);
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error(body?.error || 'Failed to load notes');
        if (!cancelled) {
          setData(body);
          setDraft(body.url ?? '');
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load notes');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  async function send(kind: 'save' | 'refresh') {
    setBusy(kind);
    setError(null);
    try {
      const response = await fetch(`/api/instructor/students/${userId}/mentoring-notes`, {
        method: kind === 'save' ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: kind === 'save' ? JSON.stringify({ url: draft }) : undefined,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error || 'Something went wrong');
      setData(body);
      setDraft(body.url ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  }

  if (!data && !error) return <div className="text-sm text-gray-500 py-2">Loading notes…</div>;

  const attempted = data?.items.filter((i) => i.attemptedAt).length ?? 0;
  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded-lg bg-white p-4">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-gray-900">Monthly action items</h4>
        {data?.items.length ? (
          <span className="text-xs text-gray-500 tabular-nums">
            {attempted}/{data.items.length} attempted
          </span>
        ) : null}
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send('save');
        }}
      >
        <input
          type="url"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Paste the student's monthly meeting notes Google Doc link"
          className="flex-1 min-w-[240px] rounded-lg border border-gray-300 px-3 py-1.5 text-sm focus:border-electric-blue focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy !== null || draft.trim() === (data?.url ?? '')}
          className="px-3 py-1.5 rounded-lg bg-electric-blue text-white text-sm font-semibold disabled:opacity-50"
        >
          {busy === 'save' ? 'Reading doc…' : 'Save'}
        </button>
        {data?.url && (
          <>
            <button
              type="button"
              onClick={() => void send('refresh')}
              disabled={busy !== null}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 text-sm font-semibold text-gray-700 hover:border-electric-blue hover:text-electric-blue disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy === 'refresh' ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <a
              href={data.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm text-electric-blue hover:underline"
            >
              Open doc <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </>
        )}
      </form>
      <p className="text-xs text-gray-500">
        The doc must be shared as &quot;Anyone with the link can view&quot;. The AI reads only the two newest dated
        entries.
        {data?.syncedAt ? ` Last read ${syncedLabel(data.syncedAt)}.` : ''}
      </p>

      {(error || data?.error) && <div className="text-sm text-red-700">{error || data?.error}</div>}

      {data?.url && data.items.length === 0 && !data.error && (
        <div className="text-sm text-gray-500">No action items found in the two newest entries.</div>
      )}

      {data && data.items.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {data.items.map((item) => (
            <li key={item.id} className="flex items-start gap-2 text-sm">
              {item.attemptedAt ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-green-600" aria-label="Attempted" />
              ) : (
                <Circle className="w-4 h-4 mt-0.5 shrink-0 text-gray-300" aria-label="Not attempted yet" />
              )}
              <div className="min-w-0">
                <span className="text-gray-900">{item.text}</span>{' '}
                <span className="text-xs text-gray-400">({shortDate(item.sourceMeetingDate, true)} notes)</span>
                {item.attemptedAt && (
                  <div className="text-xs text-gray-500" title={item.attemptedNote ?? undefined}>
                    Attempted {shortDate(item.attemptedAt)}
                    {item.attemptedNote ? `: ${item.attemptedNote}` : ''}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
