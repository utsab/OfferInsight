"use client"

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Trash2, X } from 'lucide-react';
import type { InstructorPodLog, InstructorPodLogMessage } from '@/app/lib/deep-work/rooms';
import { DEEP_WORK_TIMEZONE } from '@/app/lib/deep-work/slots';

type PodLogResponse = InstructorPodLog & { canModerate: boolean };

export function formatPacific(iso: string, withDate = false): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DEEP_WORK_TIMEZONE,
    ...(withDate ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

/** Remove a pod chat message for everyone. Throws with the server's message on failure. */
export async function removePodChatMessage(messageId: string): Promise<void> {
  const res = await fetch(`/api/instructor/pod-messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Could not remove the message.');
  }
}

/** One chat line for instructors: removed messages keep their text, greyed out. */
export function PodLogLine({
  message,
  canModerate,
  onRemove,
}: {
  message: InstructorPodLogMessage;
  canModerate: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <li className="group py-2 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-gray-900">{message.authorName}</span>
        <span className="text-xs text-gray-400 shrink-0">{formatPacific(message.createdAt)}</span>
      </div>
      <div className="flex items-start justify-between gap-2">
        <p className={`whitespace-pre-wrap break-words ${message.removed ? 'text-gray-400 line-through' : 'text-gray-800'}`}>
          {message.content}
        </p>
        {canModerate && !message.removed && (
          <button
            type="button"
            onClick={() => onRemove(message.id)}
            className="shrink-0 text-gray-300 hover:text-red-600 p-0.5"
            title="Remove this message for everyone"
            aria-label="Remove this message"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {message.removed && (
        <p className="text-xs text-gray-400">Removed{message.removedBy ? ` by ${message.removedBy}` : ''}. Students see &quot;Message removed by an instructor&quot;.</p>
      )}
    </li>
  );
}

/** A pod's whole chat log in a dialog, with remove buttons for instructors who can edit. */
export default function PodChatLog({ podId, onClose }: { podId: string; onClose: () => void }) {
  const [log, setLog] = useState<PodLogResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/instructor/deep-work/pods/${encodeURIComponent(podId)}`);
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || 'Could not load the chat log.');
      setLog(body as PodLogResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the chat log.');
    }
  }, [podId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function remove(id: string) {
    setError(null);
    try {
      await removePodChatMessage(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the message.');
    }
  }

  return (
    <div className="fixed inset-0 z-[120] bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white rounded-lg shadow-xl w-full max-w-lg max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Pod chat log"
      >
        <div className="flex items-start justify-between gap-3 border-b border-gray-200 px-4 py-3">
          <div>
            <h3 className="font-semibold text-gray-900">Pod chat</h3>
            {log && (
              <p className="text-sm text-gray-500">
                {log.slotLabel}, {formatPacific(log.scheduledStart, true)} ·{' '}
                {log.members.map((m) => `${m.name}${m.removed ? ' (removed)' : ''}`).join(', ')}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-500 hover:text-gray-900" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>
        {error && <p className="mx-4 mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        <div className="flex-1 overflow-y-auto px-4">
          {!log && !error && (
            <p className="py-6 text-sm text-gray-500 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading…
            </p>
          )}
          {log && log.messages.length === 0 && <p className="py-6 text-sm text-gray-500">No messages in this pod.</p>}
          {log && log.messages.length > 0 && (
            <ul className="divide-y divide-gray-100">
              {log.messages.map((m) => (
                <PodLogLine key={m.id} message={m} canModerate={log.canModerate} onRemove={(id) => void remove(id)} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
