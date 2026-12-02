"use client"

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, LogOut, Maximize2, Mic, MicOff, MonitorUp, Send } from 'lucide-react';
import {
  createLocalAudioTrack,
  Room,
  RoomEvent,
  Track,
  type LocalAudioTrack,
  type RemoteTrack,
  type RemoteVideoTrack,
} from 'livekit-client';
import { EnlargedScreen, RemoteScreen } from '@/components/deep-work-partner';
import {
  isObserverIdentity,
  MAX_POD_MESSAGE_CHARS,
  POD_CHAT_TOPIC,
  type PodChatEvent,
  type PodChatMessageView,
} from '@/app/lib/deep-work/pod-chat-shared';
import type { InstructorPodLog, InstructorPodLogMessage } from '@/app/lib/deep-work/rooms';
import { formatPacific, PodLogLine, removePodChatMessage } from './PodChatLog';

function toLogLine(message: PodChatMessageView, name: string): InstructorPodLogMessage {
  return {
    id: message.id,
    authorIdentity: message.authorIdentity,
    authorName: name,
    content: message.content ?? '',
    removed: message.removed,
    removedBy: null,
    createdAt: message.createdAt,
  };
}

type Student = { identity: string; name: string; screen: RemoteVideoTrack | null; micOn: boolean; speaking: boolean };

/**
 * An instructor dropped in on a pod: every student's screen, live pod chat with remove
 * buttons, and an optional mic. Students see "An instructor dropped in".
 */
export default function ObserverRoom({
  podId,
  plans = {},
  onClose,
}: {
  podId: string;
  /** Each student's session plan by user id (from the Rooms tab, refreshed every 15 seconds) */
  plans?: Record<string, string | null>;
  onClose: () => void;
}) {
  const roomRef = useRef<Room | null>(null);
  const micRef = useRef<LocalAudioTrack | null>(null);
  const audioEls = useRef<Set<HTMLMediaElement>>(new Set());
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'error'>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  const [otherInstructors, setOtherInstructors] = useState(0);
  const [log, setLog] = useState<(InstructorPodLog & { canModerate: boolean }) | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [micBusy, setMicBusy] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [enlarged, setEnlarged] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const loadLog = useCallback(async () => {
    const res = await fetch(`/api/instructor/deep-work/pods/${encodeURIComponent(podId)}`);
    if (res.ok) setLog(await res.json());
  }, [podId]);

  const refresh = useCallback((room: Room) => {
    const list: Student[] = [];
    let observers = 0;
    room.remoteParticipants.forEach((p) => {
      if (isObserverIdentity(p.identity)) {
        observers += 1;
        return;
      }
      const pub = p.getTrackPublication(Track.Source.ScreenShare);
      list.push({
        identity: p.identity,
        name: p.name || 'Student',
        screen: pub?.isSubscribed && pub.videoTrack ? (pub.videoTrack as RemoteVideoTrack) : null,
        micOn: p.isMicrophoneEnabled,
        speaking: p.isSpeaking,
      });
    });
    setStudents(list);
    setOtherInstructors(observers);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    const update = () => refresh(room);
    room
      .on(RoomEvent.ParticipantConnected, update)
      .on(RoomEvent.ParticipantDisconnected, update)
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
        if (track.kind === Track.Kind.Audio) {
          const el = track.attach();
          el.style.display = 'none';
          document.body.appendChild(el);
          audioEls.current.add(el);
        }
        update();
      })
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        track.detach().forEach((el) => {
          el.remove();
          audioEls.current.delete(el);
        });
        update();
      })
      .on(RoomEvent.TrackPublished, update)
      .on(RoomEvent.TrackUnpublished, update)
      .on(RoomEvent.TrackMuted, update)
      .on(RoomEvent.TrackUnmuted, update)
      .on(RoomEvent.ActiveSpeakersChanged, update)
      .on(RoomEvent.AudioPlaybackStatusChanged, () => setAudioBlocked(!room.canPlaybackAudio))
      .on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
        if (topic !== POD_CHAT_TOPIC) return;
        try {
          const event = JSON.parse(new TextDecoder().decode(payload)) as PodChatEvent;
          setLog((prev) => {
            if (!prev) return prev;
            if (event.type === 'removed') {
              return { ...prev, messages: prev.messages.map((m) => (m.id === event.messageId ? { ...m, removed: true } : m)) };
            }
            if (prev.messages.some((m) => m.id === event.message.id)) return prev;
            const name = prev.members.find((m) => m.userId === event.message.authorIdentity)?.name ?? event.message.authorName;
            return { ...prev, messages: [...prev.messages, toLogLine(event.message, name)] };
          });
        } catch {
          // ignore malformed packets
        }
      });

    (async () => {
      try {
        void loadLog();
        const res = await fetch(`/api/instructor/deep-work/pods/${encodeURIComponent(podId)}/observe`, { method: 'POST' });
        const body = (await res.json().catch(() => ({}))) as { token?: string; url?: string; error?: string };
        if (!res.ok || !body.token || !body.url) throw new Error(body.error || 'Could not join the pod.');
        if (cancelled) return;
        await room.connect(body.url, body.token);
        if (cancelled) return;
        setStatus('connected');
        setAudioBlocked(!room.canPlaybackAudio);
        update();
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        setError(err instanceof Error ? err.message : 'Could not join the pod.');
      }
    })();

    return () => {
      cancelled = true;
      roomRef.current = null;
      micRef.current?.stop();
      micRef.current = null;
      audioEls.current.forEach((el) => el.remove());
      audioEls.current.clear();
      void room.disconnect(true);
    };
  }, [podId, loadLog, refresh]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: 'end' });
  }, [log?.messages.length]);

  async function toggleMic() {
    const room = roomRef.current;
    if (!room || micBusy) return;
    setMicBusy(true);
    try {
      if (micRef.current) {
        const track = micRef.current;
        micRef.current = null;
        await room.localParticipant.unpublishTrack(track, true).catch(() => {});
        track.stop();
        setMicOn(false);
      } else {
        const track = await createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true });
        await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
        micRef.current = track;
        setMicOn(true);
      }
    } catch {
      setError('Could not turn on your mic. Check that the browser is allowed to use it.');
    } finally {
      setMicBusy(false);
    }
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(`/api/instructor/deep-work/pods/${encodeURIComponent(podId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: PodChatMessageView; error?: string };
      if (!res.ok || !body.message) throw new Error(body.error || 'Could not send your message.');
      const message = body.message;
      setDraft('');
      setLog((prev) =>
        !prev || prev.messages.some((m) => m.id === message.id)
          ? prev
          : { ...prev, messages: [...prev.messages, toLogLine(message, message.authorName)] }
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send your message.');
    } finally {
      setSending(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await removePodChatMessage(id);
      setLog((prev) => prev && { ...prev, messages: prev.messages.map((m) => (m.id === id ? { ...m, removed: true } : m)) });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the message.');
    }
  }

  const enlargedStudent = students.find((s) => s.identity === enlarged);
  const pill = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold border';

  return (
    <div className="fixed inset-0 z-[120] bg-black/60 flex items-stretch justify-center p-2 sm:p-6">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-6xl flex flex-col overflow-hidden" role="dialog" aria-label="Watching a pod">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 px-4 py-3">
          <div>
            <h3 className="font-semibold text-gray-900">Watching a pod</h3>
            <p className="text-sm text-gray-500">
              {log ? `${log.slotLabel}, ${formatPacific(log.scheduledStart, true)}` : 'Loading…'}
              {otherInstructors > 0 && ` · ${otherInstructors} other instructor${otherInstructors > 1 ? 's' : ''} here`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {status === 'connected' && (
              <button
                type="button"
                onClick={() => void toggleMic()}
                disabled={micBusy}
                className={`${pill} ${
                  micOn ? 'border-green-300 bg-green-50 text-green-800' : 'border-electric-blue bg-electric-blue text-white hover:opacity-90'
                } disabled:opacity-50`}
              >
                {micBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : micOn ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
                {micOn ? 'Mic on: students hear you (click to mute)' : 'Talk to the students'}
              </button>
            )}
            <button type="button" onClick={onClose} className={`${pill} border-gray-300 hover:bg-gray-100`}>
              <LogOut className="w-4 h-4" /> Leave
            </button>
          </div>
        </div>
        {audioBlocked && (
          <button
            type="button"
            onClick={() => void roomRef.current?.startAudio().then(() => setAudioBlocked(false))}
            className="mx-4 mt-3 rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-sm text-amber-900 text-left"
          >
            Your browser paused the students&apos; audio. Click here to hear them.
          </button>
        )}
        {error && <p className="mx-4 mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="overflow-y-auto p-4">
            {status === 'connecting' && (
              <p className="text-sm text-gray-500 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Joining the pod…
              </p>
            )}
            {status === 'connected' && students.length === 0 && (
              <p className="text-sm text-gray-500">No students are connected to this pod right now.</p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {students.map((s) => (
                <div key={s.identity} className="border border-gray-200 rounded-lg p-2">
                  <div className="flex items-center justify-between gap-2 mb-2 text-sm">
                    <span className="font-medium text-gray-900 truncate">{s.name}</span>
                    <span className="flex items-center gap-1.5 text-xs">
                      {s.micOn && <Mic className={`w-3.5 h-3.5 ${s.speaking ? 'text-green-600' : 'text-gray-400'}`} />}
                      {s.speaking && <span className="text-green-700">Talking</span>}
                    </span>
                  </div>
                  {s.screen ? (
                    <button
                      type="button"
                      onClick={() => setEnlarged(s.identity)}
                      className="relative block w-full group"
                      aria-label={`Enlarge ${s.name}'s screen`}
                    >
                      <RemoteScreen track={s.screen} className="w-full aspect-video rounded bg-black object-contain" />
                      <Maximize2 className="absolute top-2 right-2 w-4 h-4 text-white opacity-0 group-hover:opacity-100" />
                    </button>
                  ) : (
                    <div className="w-full aspect-video rounded bg-gray-100 flex flex-col items-center justify-center gap-1 text-xs text-gray-500">
                      <MonitorUp className="w-5 h-5" /> Not sharing their screen
                    </div>
                  )}
                  <p className="mt-2 text-xs whitespace-pre-wrap break-words">
                    <span className="font-semibold text-gray-700">Plan: </span>
                    {plans[s.identity] ? (
                      <span className="text-gray-800">{plans[s.identity]}</span>
                    ) : (
                      <span className="text-gray-400">Not written yet</span>
                    )}
                  </p>
                </div>
              ))}
            </div>
          </div>
          <div className="border-t lg:border-t-0 lg:border-l border-gray-200 flex flex-col min-h-[240px]">
            <h4 className="px-4 pt-3 font-semibold text-gray-900 text-sm">Pod chat</h4>
            <div className="flex-1 overflow-y-auto px-4">
              {log && log.messages.length === 0 && <p className="py-3 text-sm text-gray-500">No messages yet.</p>}
              <ul className="divide-y divide-gray-100">
                {log?.messages.map((m) => (
                  <PodLogLine key={m.id} message={m} canModerate={log.canModerate} onRemove={(id) => void remove(id)} />
                ))}
              </ul>
              <div ref={chatEndRef} />
            </div>
            <form onSubmit={send} className="border-t border-gray-200 p-3">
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
                  placeholder="Message the students"
                  disabled={sending}
                  className="flex-1 resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
                <button
                  type="submit"
                  disabled={sending || !draft.trim()}
                  aria-label="Send to the pod"
                  className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
                >
                  {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                </button>
              </div>
              <p className="mt-1.5 text-xs text-gray-400">Students see this in their Pod tab, labelled as you.</p>
            </form>
          </div>
        </div>
      </div>
      {enlargedStudent && (
        <EnlargedScreen name={enlargedStudent.name} track={enlargedStudent.screen} onClose={() => setEnlarged(null)} />
      )}
    </div>
  );
}
