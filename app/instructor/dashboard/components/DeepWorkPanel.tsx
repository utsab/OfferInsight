"use client"

import { useEffect, useState } from 'react';
import type { DeepWorkHistoryEntry, InstructorDeepWorkView } from '@/app/lib/deep-work/instructor-view';
import { DEEP_WORK_TIMEZONE } from '@/app/lib/deep-work/slots';
import MentoringNotesPanel from './MentoringNotesPanel';
import PodChatLog from './PodChatLog';

/** "Mon, Nov 30, 7:00 PM PST" */
function formatSessionDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DEEP_WORK_TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));
}

function Badge({ tone, children }: { tone: 'green' | 'red' | 'amber' | 'gray' | 'blue'; children: React.ReactNode }) {
  const tones = {
    green: 'bg-green-50 text-green-700 border-green-200',
    red: 'bg-red-50 text-red-700 border-red-200',
    amber: 'bg-amber-50 text-amber-700 border-amber-200',
    gray: 'bg-gray-50 text-gray-600 border-gray-200',
    blue: 'bg-blue-50 text-electric-blue border-blue-200',
  };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-xs font-semibold ${tones[tone]}`}>
      {children}
    </span>
  );
}

function SessionBadges({ entry }: { entry: Extract<DeepWorkHistoryEntry, { kind: 'session' }> }) {
  const ended = Date.parse(entry.scheduledEnd) <= Date.now();
  return (
    <>
      {entry.practice && <Badge tone="gray">Practice</Badge>}
      {!ended && entry.status !== 'COMPLETED' ? (
        <Badge tone="blue">In progress</Badge>
      ) : entry.lateMinutes !== null ? (
        <Badge tone="amber">Late (joined {entry.lateMinutes} min in)</Badge>
      ) : (
        <Badge tone="green">Attended</Badge>
      )}
      {entry.endedEarlyMinutes !== null && entry.endedEarlyAt && (
        <Badge tone="amber">
          Ended early ({entry.endedEarlyMinutes} min early, at{' '}
          {new Intl.DateTimeFormat('en-US', { timeZone: DEEP_WORK_TIMEZONE, hour: 'numeric', minute: '2-digit' }).format(
            new Date(entry.endedEarlyAt)
          )}
          )
        </Badge>
      )}
      {entry.sharedScreen ? (
        <Badge tone="green">
          Shared screen{entry.shareDelayMinutes !== null ? ` (after ${entry.shareDelayMinutes} min)` : ''}
        </Badge>
      ) : (
        (ended || entry.status === 'COMPLETED') && <Badge tone="red">Never shared screen</Badge>
      )}
      {entry.stoppedSharingEarly && <Badge tone="amber">Stopped sharing early</Badge>}
      {entry.checkedIn && <Badge tone="green">Checked in with partner</Badge>}
      {entry.firstCheckOnTrack === true && <Badge tone="green">On track at 30 min</Badge>}
      {entry.firstCheckOnTrack === false && <Badge tone="amber">Drifted at 30 min</Badge>}
      {entry.firstCheckOnTrack === null && ended && <Badge tone="gray">No 30-min check</Badge>}
    </>
  );
}

export default function DeepWorkPanel({ userId }: { userId: string }) {
  const [data, setData] = useState<InstructorDeepWorkView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [logPod, setLogPod] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/instructor/students/${userId}/deep-work`);
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error(body?.error || 'Failed to load Deep Work');
        if (!cancelled) setData(body);
      } catch (err) {
        console.error('Error loading Deep Work:', err);
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load Deep Work');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (error) return <div className="text-sm text-red-700 py-2">{error}</div>;
  if (!data) return <div className="text-sm text-gray-500 py-2">Loading Deep Work…</div>;

  const { slots, stats, history } = data;
  return (
    <div className="flex flex-col gap-3">
      <MentoringNotesPanel userId={userId} />
      <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-gray-700">
        <span>
          <span className="text-gray-500">Sessions: </span>
          {slots.length ? slots.join(', ') : 'None picked'}
        </span>
        <span>
          <span className="text-gray-500">Attended: </span>
          <span className="font-semibold tabular-nums">{stats.attended}</span>
        </span>
        <span>
          <span className="text-gray-500">Late: </span>
          <span className={`font-semibold tabular-nums ${stats.late ? 'text-amber-700' : ''}`}>{stats.late}</span>
        </span>
        <span>
          <span className="text-gray-500">Ended early: </span>
          <span className={`font-semibold tabular-nums ${stats.endedEarly ? 'text-amber-700' : ''}`}>{stats.endedEarly}</span>
        </span>
        <span>
          <span className="text-gray-500">Absences: </span>
          <span className={`font-semibold tabular-nums ${stats.absences ? 'text-red-700' : ''}`}>{stats.absences}</span>
        </span>
        <span>
          <span className="text-gray-500">Skipped: </span>
          <span className="font-semibold tabular-nums">{stats.skipped}</span>
        </span>
        <span>
          <span className="text-gray-500">Moved: </span>
          <span className="font-semibold tabular-nums">{stats.moved}</span>
        </span>
        <span>
          <span className="text-gray-500">Shared screen: </span>
          <span className={`font-semibold tabular-nums ${stats.sharedScreen < stats.attended ? 'text-red-700' : ''}`}>
            {stats.attended ? `${stats.sharedScreen}/${stats.attended}` : '-'}
          </span>
        </span>
        <span>
          <span className="text-gray-500">On track at 30 min: </span>
          <span className="font-semibold tabular-nums">
            {stats.checked ? `${stats.onTrack}/${stats.checked}` : '-'}
          </span>
        </span>
      </div>

      {history.length === 0 ? (
        <div className="text-sm text-gray-500 py-2">No Deep Work sessions yet.</div>
      ) : (
        <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg overflow-hidden bg-white max-h-[480px] overflow-y-auto">
          {history.map((entry) => (
            <li key={`${entry.kind}-${entry.id}`} className="px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-900">{formatSessionDate(entry.scheduledStart)}</span>
                {entry.kind === 'change' ? (
                  entry.action === 'skip' ? (
                    <Badge tone="gray">Skipped this week</Badge>
                  ) : (
                    <Badge tone="gray">Moved to {formatSessionDate(entry.newStart!)}</Badge>
                  )
                ) : entry.kind === 'absence' ? (
                  <>
                    <Badge tone="red">{entry.skipped ? 'Absent (skipped ahead)' : 'Absent'}</Badge>
                    {!entry.emailed && !entry.skipped && <Badge tone="gray">Email not sent</Badge>}
                  </>
                ) : (
                  <SessionBadges entry={entry} />
                )}
                {entry.kind !== 'change' && entry.movedFromStart && (
                  <Badge tone="gray">Moved from {formatSessionDate(entry.movedFromStart)}</Badge>
                )}
                {entry.kind === 'change' && Date.parse(entry.scheduledStart) > Date.now() && (
                  <Badge tone="blue">Upcoming</Badge>
                )}
              </div>
              {entry.kind === 'session' && (
                <dl className="mt-2 grid grid-cols-[70px_1fr] gap-x-3 gap-y-1">
                  <dt className="text-gray-500">Plan</dt>
                  <dd className="text-gray-900 whitespace-pre-wrap">{entry.plan || <span className="text-gray-400">Not captured</span>}</dd>
                  <dt className="text-gray-500">Summary</dt>
                  <dd className="text-gray-900 whitespace-pre-wrap">{entry.summary || <span className="text-gray-400">Not captured</span>}</dd>
                  {entry.podId && (
                    <>
                      <dt className="text-gray-500">Partner</dt>
                      <dd className="text-gray-900">
                        {entry.partnerNames.length ? entry.partnerNames.join(', ') : <span className="text-gray-400">Nobody joined</span>}
                        {entry.removedFromPod && <span className="text-gray-500"> (removed from pod by an instructor)</span>}
                        {' · '}
                        <button type="button" onClick={() => setLogPod(entry.podId)} className="font-semibold text-electric-blue">
                          Pod chat
                        </button>
                      </dd>
                    </>
                  )}
                </dl>
              )}
            </li>
          ))}
        </ul>
      )}
      {logPod && <PodChatLog podId={logPod} onClose={() => setLogPod(null)} />}
    </div>
  );
}
