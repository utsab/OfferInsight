"use client"

import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Flag,
  Headphones,
  Loader2,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { RemoteVideoTrack } from 'livekit-client';
import type { DeepWorkPodPayload } from '@/app/lib/deep-work/pods';

/** What the room page knows live about one partner, from LiveKit. */
export type PartnerLive = {
  connected: boolean;
  screen: RemoteVideoTrack | null;
  micOn: boolean;
  speaking: boolean;
};

/** Your own audio controls, shown on the partner card once you're paired. */
export type PodAudioControls = {
  micOn: boolean;
  micBusy: boolean;
  micError: string | null;
  speaking: boolean;
  onToggleMic: () => void;
  roomMuted: boolean;
  onToggleRoomMute: () => void;
  /** The browser blocked playback until a click */
  audioBlocked: boolean;
  onEnableAudio: () => void;
  headphoneHint: boolean;
  onDismissHint: () => void;
  /** Partners you hid: no screen, no audio, chat greyed */
  hidden: string[];
  onToggleHide: (identity: string) => void;
};

function pacificTime(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

/**
 * A partner's screen. With adaptive streaming, LiveKit sends the small layer while this
 * element is a tile and the sharp layer once it's enlarged, based on the element's size.
 */
export function RemoteScreen({ track, className }: { track: RemoteVideoTrack; className?: string }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <video ref={ref} autoPlay muted playsInline className={className} />;
}

/** The partner card above "Your screen": who you're paired with and their screen as a tile. */
export function PartnerCard({
  pod,
  live,
  onEnlarge,
  onReport,
  audio,
  instructorHere = false,
  chat,
}: {
  pod: DeepWorkPodPayload;
  live: Record<string, PartnerLive>;
  onEnlarge: (identity: string) => void;
  onReport: (identity: string) => void;
  audio: PodAudioControls;
  /** An instructor dropped in on the pod */
  instructorHere?: boolean;
  /** Pod chat, collapsible at the bottom of the card */
  chat?: { open: boolean; unread: boolean; onToggle: () => void; panel: React.ReactNode };
}) {
  if (!pod.enabled || pod.state === 'solo') return null;
  const title = pod.partners.length > 1 ? 'Your partners' : 'Your partner';
  const paired = pod.state === 'paired';
  const pill = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold border';
  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-electric-blue" />
          <h2 className="font-semibold text-gray-900">{paired ? title : 'Partner'}</h2>
        </div>
        {(paired || instructorHere) && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={audio.onToggleMic}
              disabled={audio.micBusy}
              className={`${pill} ${
                audio.micOn
                  ? `border-green-300 bg-green-50 text-green-800 ${audio.speaking ? 'ring-2 ring-green-400' : ''}`
                  : 'border-gray-300 bg-white text-gray-800 hover:bg-gray-100'
              } disabled:opacity-50`}
            >
              {audio.micBusy ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : audio.micOn ? (
                <Mic className="w-4 h-4" />
              ) : (
                <MicOff className="w-4 h-4" />
              )}
              {audio.micOn ? 'Mute mic' : 'Unmute'}
            </button>
            <button
              type="button"
              onClick={audio.onToggleRoomMute}
              className={`${pill} border-gray-300 bg-white text-gray-800 hover:bg-gray-100`}
              title={audio.roomMuted ? 'Hear your partner again' : 'Silence your partner for yourself'}
            >
              {audio.roomMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              {audio.roomMuted ? 'Unmute room' : 'Mute room'}
            </button>
          </div>
        )}
      </div>
      {instructorHere && (
        <p className="mb-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
          An instructor dropped in. They can see your screens, and may talk to you or write in the Pod tab.
        </p>
      )}
      {audio.audioBlocked && (paired || instructorHere) && (!audio.roomMuted || instructorHere) && (
        <button
          type="button"
          onClick={audio.onEnableAudio}
          className="mb-3 w-full rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-sm text-amber-900 text-left"
        >
          Your browser paused your partner&apos;s audio. Click here to hear them.
        </button>
      )}
      {audio.micError && <p className="mb-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{audio.micError}</p>}
      {audio.headphoneHint && (
        <p className="mb-3 flex items-center justify-between gap-2 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
          <span className="inline-flex items-center gap-2">
            <Headphones className="w-4 h-4" /> Use headphones so your partner doesn&apos;t hear an echo.
          </span>
          <button type="button" onClick={audio.onDismissHint} className="p-0.5" aria-label="Dismiss">
            <X className="w-4 h-4" />
          </button>
        </p>
      )}
      {pod.state === 'waiting_for_start' && (
        <p className="text-sm text-gray-600">
          You&apos;ll be paired with a random partner when the session starts at {pacificTime(pod.pairsAtIso)} PT.
          Check in once they arrive, or move on to your plan.
        </p>
      )}
      {pod.state === 'waiting_for_partner' && (
        <p className="text-sm text-gray-600 inline-flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
          Waiting for a partner. You&apos;ll be paired as soon as someone else joins this session.
        </p>
      )}
      {pod.state === 'paired' && (
        <div className="flex flex-wrap gap-4">
          {pod.partners.map((partner) => {
            const state = live[partner.identity];
            const here = partner.active && state?.connected;
            const isHidden = audio.hidden.includes(partner.identity);
            const status = !partner.active ? 'Left the session' : here ? 'Here' : 'Not connected';
            return (
              <div key={partner.identity} className="w-full sm:w-64">
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="font-medium text-gray-900 truncate">{partner.name}</span>
                    {here && !isHidden && state?.micOn && (
                      <Mic
                        className={`w-3.5 h-3.5 shrink-0 ${state.speaking ? 'text-green-600' : 'text-gray-400'}`}
                        aria-label={state.speaking ? 'Talking' : 'Mic on'}
                      />
                    )}
                    {here && !isHidden && state?.speaking && <span className="text-xs text-green-700">Talking</span>}
                  </span>
                  <span className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => audio.onToggleHide(partner.identity)}
                    className="text-gray-400 hover:text-gray-700 p-0.5"
                    aria-label={isHidden ? `Show ${partner.name} again` : `Hide ${partner.name}`}
                    title={isHidden ? `Show ${partner.name} again` : `Hide ${partner.name} (their screen, audio and chat) for you`}
                  >
                    {isHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => onReport(partner.identity)}
                    className="text-gray-400 hover:text-red-600 p-0.5"
                    aria-label={`Report ${partner.name}`}
                    title={`Report ${partner.name}`}
                  >
                    <Flag className="w-3.5 h-3.5" />
                  </button>
                  <span
                    className={`text-xs px-2 py-0.5 rounded-full ${
                      here ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'
                    }`}
                  >
                    {status}
                  </span>
                  </span>
                </div>
                {isHidden ? (
                  <div className="w-full aspect-video rounded-lg bg-gray-100 flex flex-col items-center justify-center gap-2 text-xs text-gray-500 px-3 text-center">
                    You hid {partner.name}.
                    <button
                      type="button"
                      onClick={() => audio.onToggleHide(partner.identity)}
                      className="font-semibold text-electric-blue"
                    >
                      Show again
                    </button>
                  </div>
                ) : state?.screen ? (
                  <button
                    type="button"
                    onClick={() => onEnlarge(partner.identity)}
                    className="group relative block w-full aspect-video rounded-lg overflow-hidden bg-gray-900"
                    aria-label={`Enlarge ${partner.name}'s screen`}
                  >
                    <RemoteScreen track={state.screen} className="w-full h-full object-contain" />
                    <span className="absolute top-1.5 right-1.5 rounded bg-black/60 p-1 text-white opacity-80 group-hover:opacity-100">
                      <Maximize2 className="w-3.5 h-3.5" />
                    </span>
                  </button>
                ) : (
                  <div className="w-full aspect-video rounded-lg bg-gray-100 flex items-center justify-center text-xs text-gray-500 px-3 text-center">
                    {here ? 'Not sharing their screen right now' : !partner.active ? 'Their session ended' : 'Not here yet'}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {chat && (
        <div className="mt-3 border-t border-gray-200 pt-3">
          <button
            type="button"
            onClick={chat.onToggle}
            className="w-full flex items-center justify-between gap-2 text-sm font-semibold text-gray-800"
            aria-expanded={chat.open}
          >
            <span className="inline-flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-electric-blue" /> Pod chat
              {chat.unread && <span className="w-2 h-2 rounded-full bg-red-500" aria-label="New messages" />}
            </span>
            {chat.open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
          {chat.open && <div className="mt-2 h-72 flex flex-col border border-gray-200 rounded-lg overflow-hidden">{chat.panel}</div>}
        </div>
      )}
    </section>
  );
}

/** A partner's screen, enlarged over the page. */
export function EnlargedScreen({
  name,
  track,
  onClose,
}: {
  name: string;
  track: RemoteVideoTrack | null;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[130] bg-black/80 flex flex-col p-4" role="dialog" aria-label={`${name}'s screen`}>
      <div className="flex items-center justify-between text-white mb-3">
        <p className="font-semibold">{name}&apos;s screen</p>
        <button type="button" onClick={onClose} className="rounded p-1.5 hover:bg-white/10" aria-label="Close">
          <X className="w-5 h-5" />
        </button>
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center">
        {track ? (
          <RemoteScreen track={track} className="max-w-full max-h-full w-full h-full object-contain" />
        ) : (
          <p className="text-gray-300 text-sm">{name} stopped sharing.</p>
        )}
      </div>
    </div>
  );
}

/** Shown once, on the first session with pods: your partner sees your screen. */
export function PodNotice({ busy, onAccept }: { busy: boolean; onAccept: () => void }) {
  return (
    <div className="fixed inset-0 z-[120] bg-black/50 flex items-center justify-center p-4" role="dialog" aria-label="Working with a partner">
      <div className="max-w-md w-full rounded-lg bg-white p-6 shadow-xl">
        <div className="flex items-center gap-2 mb-3">
          <MonitorUp className="w-5 h-5 text-electric-blue" />
          <h2 className="text-lg font-semibold text-gray-900">You&apos;ll work with a partner</h2>
        </div>
        <ul className="list-disc pl-5 space-y-2 text-sm text-gray-700">
          <li>Each session pairs you with a random partner from the same time slot.</li>
          <li>
            While you share, your partner sees your screen as a small tile and can click to enlarge it. Sharing is
            required for the first 30 minutes.
          </li>
          <li>Close private tabs and turn on Do Not Disturb before you share.</li>
          <li>You can chat with your partner in the Pod tab. Instructors can read pod chat.</li>
          <li>Your chat with the AI host stays private. Nothing is recorded.</li>
        </ul>
        <button
          type="button"
          onClick={onAccept}
          disabled={busy}
          className="mt-5 w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          Got it
        </button>
      </div>
    </div>
  );
}

/** Report a partner (and optionally one of their messages) to the instructors. */
export function ReportDialog({
  name,
  messageText,
  onSubmit,
  onClose,
}: {
  name: string;
  messageText: string | null;
  onSubmit: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(reason.trim());
      setSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the report.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="fixed inset-0 z-[120] bg-black/50 flex items-center justify-center p-4" role="dialog" aria-label={`Report ${name}`}>
      <div className="max-w-md w-full rounded-lg bg-white p-6 shadow-xl">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold text-gray-900">Report {name}</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>
        {sent ? (
          <>
            <p className="text-sm text-gray-700">
              Thanks. An instructor will take a look. You can keep working in the meantime.
            </p>
            <button
              type="button"
              onClick={onClose}
              className="mt-5 w-full px-4 py-2 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90"
            >
              Done
            </button>
          </>
        ) : (
          <form onSubmit={submit}>
            {messageText !== null && (
              <p className="mb-3 rounded-lg bg-gray-100 px-3 py-2 text-sm text-gray-800 whitespace-pre-wrap">{messageText}</p>
            )}
            <label className="block text-sm text-gray-700 mb-1" htmlFor="report-reason">
              What happened? (optional)
            </label>
            <textarea
              id="report-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
              rows={3}
              className="w-full resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-electric-blue focus:ring-electric-blue"
            />
            {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
            <button
              type="submit"
              disabled={busy}
              className="mt-4 w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:opacity-90 disabled:opacity-50"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              Send report to instructors
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
