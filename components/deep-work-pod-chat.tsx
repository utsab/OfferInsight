"use client"

import { useEffect, useRef, useState } from 'react';
import { Flag, Send } from 'lucide-react';
import { isObserverIdentity, MAX_POD_MESSAGE_CHARS, type PodChatMessageView } from '@/app/lib/deep-work/pod-chat-shared';

/** The Pod tab: chat between partners. Not locked by the screen-share rule. */
export function PodChatPanel({
  messages,
  you,
  paired,
  canSend,
  onSend,
  onReport,
  hidden = [],
}: {
  messages: PodChatMessageView[];
  /** The student's own identity, to tell their messages apart */
  you: string;
  /** False before pairing: nobody to chat with yet */
  paired: boolean;
  /** False once the session is finished */
  canSend: boolean;
  onSend: (content: string) => Promise<void>;
  onReport: (message: PodChatMessageView) => void;
  /** Partners you hid: their messages are greyed out */
  hidden?: string[];
}) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend(content);
      setDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send your message.');
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <div className="flex-1 overflow-y-auto show-scrollbar px-4 py-3 space-y-3">
        {!paired && messages.length === 0 && (
          <p className="text-sm text-gray-500">You can chat with your partner here once you&apos;re paired.</p>
        )}
        {paired && messages.length === 0 && (
          <p className="text-sm text-gray-500">Say hi to your partner, or share what you&apos;re working on.</p>
        )}
        {messages.map((m) => {
          const mine = m.authorIdentity === you;
          const fromInstructor = isObserverIdentity(m.authorIdentity);
          if (!mine && hidden.includes(m.authorIdentity)) {
            return (
              <p key={m.id} className="text-xs italic text-gray-400">
                Hidden message from {m.authorName}
              </p>
            );
          }
          return (
            <div key={m.id} className={`group flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
              {!mine && (
                <span className={`text-xs mb-0.5 ${fromInstructor ? 'font-semibold text-electric-blue' : 'text-gray-500'}`}>
                  {m.authorName}
                </span>
              )}
              <div className="flex items-center gap-1.5 max-w-[85%]">
                <div
                  className={`rounded-lg px-3 py-2 text-sm whitespace-pre-wrap break-words ${
                    m.removed
                      ? 'bg-gray-50 text-gray-400 italic'
                      : mine
                        ? 'bg-electric-blue text-white'
                        : fromInstructor
                          ? 'bg-blue-50 border border-blue-200 text-gray-900'
                          : 'bg-gray-100 text-gray-900'
                  }`}
                >
                  {m.removed ? 'Message removed by an instructor' : m.content}
                </div>
                {!mine && !m.removed && !fromInstructor && (
                  <button
                    type="button"
                    onClick={() => onReport(m)}
                    className="shrink-0 text-gray-300 hover:text-red-600 opacity-0 group-hover:opacity-100 focus:opacity-100"
                    aria-label="Report this message"
                    title="Report this message"
                  >
                    <Flag className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
      {error && <p className="mx-4 mb-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      {canSend && paired ? (
        <form onSubmit={submit} className="border-t border-gray-200 p-3">
          <div className="flex items-end gap-2">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              maxLength={MAX_POD_MESSAGE_CHARS}
              rows={2}
              placeholder="Message your partner"
              disabled={sending}
              className="flex-1 resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-electric-blue focus:ring-electric-blue"
            />
            <button
              type="submit"
              disabled={sending || !draft.trim()}
              aria-label="Send to your partner"
              className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
          <p className="mt-1.5 text-xs text-gray-400">Instructors can read pod chat.</p>
        </form>
      ) : (
        <div className="border-t border-gray-200 px-4 py-3 text-xs text-gray-400">Instructors can read pod chat.</div>
      )}
    </>
  );
}
