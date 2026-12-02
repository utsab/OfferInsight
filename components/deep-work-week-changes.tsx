"use client"

import { useState } from 'react';
import { CalendarX, Loader2, MoveRight, Undo2 } from 'lucide-react';
import type { WeekChange } from '@/app/lib/deep-work/overrides';
import type { DeepWorkSchedule } from '@/app/lib/deep-work/slots';

/**
 * Account page: the student's sessions for this week and next, each of which can be skipped
 * or moved to another open slot that same week, without changing the weekly picks.
 */
export default function DeepWorkWeekChanges({
  schedule,
  onUpdate,
}: {
  schedule: DeepWorkSchedule;
  onUpdate: (schedule: DeepWorkSchedule) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const weeks = schedule.weekChanges ?? [];
  if (weeks.length === 0) return null;

  async function send(change: WeekChange, method: 'POST' | 'DELETE', body: Record<string, string>) {
    setBusy(change.originalStartIso);
    setError(null);
    try {
      const res = await fetch('/api/deep-work/schedule/override', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ originalStart: change.originalStartIso, ...body }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not change that session.');
      onUpdate(data as DeepWorkSchedule);
      setMoving(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change that session.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mb-4">
      <h3 className="text-base font-semibold text-gray-900">Can&apos;t make one?</h3>
      <p className="text-sm text-gray-500 mt-0.5">
        Move a single session to another open time that same week (Monday to Sunday), or skip it.
        Your weekly picks stay the same.
      </p>
      {error && (
        <div className="mt-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>
      )}
      <ul className="mt-3 divide-y divide-gray-100 border border-gray-200 rounded-lg bg-white">
        {weeks.map((change) => {
          const isBusy = busy === change.originalStartIso;
          return (
            <li key={change.originalStartIso} className="px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className={change.status === 'scheduled' ? 'font-medium text-gray-900' : 'text-gray-400 line-through'}>
                    {change.label}
                  </span>
                  {change.status === 'skipped' && <span className="ml-2 text-gray-600">Skipped</span>}
                  {change.status === 'moved' && (
                    <span className="ml-2 text-gray-900">
                      <MoveRight className="inline w-4 h-4 -mt-0.5 text-gray-400" />{' '}
                      <span className="font-medium">{change.newLabel}</span>
                    </span>
                  )}
                </div>
                {change.canChange && (
                  <div className="flex flex-wrap items-center gap-2">
                    {isBusy && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
                    {change.status === 'scheduled' ? (
                      <>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => send(change, 'POST', { action: 'skip' })}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                        >
                          <CalendarX className="w-4 h-4" /> Skip this week
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null || change.moveOptions.length === 0}
                          title={change.moveOptions.length === 0 ? 'No open sessions left that week' : undefined}
                          onClick={() => setMoving(moving === change.originalStartIso ? null : change.originalStartIso)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-electric-blue text-electric-blue hover:bg-blue-50 disabled:opacity-50"
                        >
                          <MoveRight className="w-4 h-4" /> Move
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => send(change, 'DELETE', {})}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                      >
                        <Undo2 className="w-4 h-4" /> Undo
                      </button>
                    )}
                  </div>
                )}
              </div>
              {moving === change.originalStartIso && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="text-gray-500">Move to:</span>
                  {change.moveOptions.map((option) => (
                    <button
                      key={option.startIso}
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        send(change, 'POST', { action: 'move', newSlotKey: option.slotKey, newStart: option.startIso })
                      }
                      className="px-3 py-1.5 rounded-lg border-2 border-gray-200 hover:border-electric-blue text-gray-900 disabled:opacity-50"
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-gray-400 mt-1.5">
        A skipped session still counts as an absence, but you won&apos;t get reminders for it. Moving it doesn&apos;t. Changes close when the session starts.
      </p>
    </div>
  );
}
