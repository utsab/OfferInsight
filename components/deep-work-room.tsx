"use client"

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Brain, ChevronDown, ChevronUp, Loader2, MonitorUp, MonitorX, Send, Square } from 'lucide-react';
import {
  createLocalAudioTrack,
  createLocalScreenTracks,
  Room,
  RoomEvent,
  ScreenSharePresets,
  Track,
  TrackEvent,
  type LocalAudioTrack,
  type LocalVideoTrack,
  type RemoteTrack,
  type RemoteVideoTrack,
} from 'livekit-client';
import type { DeepWorkPodPayload } from '@/app/lib/deep-work/pods';
import type { DeepWorkSessionPayload } from '@/app/lib/deep-work/sessions';
import {
  MAX_STUDENT_MESSAGE_CHARS,
  sessionSteps,
  shareReminderDelayMs,
  wrapUpStartsAt,
} from '@/app/lib/deep-work/sessions';
import { isVideoSourceStartError, screenCaptureResolution, shareErrorMessage } from '@/app/lib/deep-work/screen-capture';
import {
  buildContactSheet,
  captureFrame,
  playDriftAlarm,
  playEndFanfare,
  unlockAlertSound,
  type CapturedFrame,
} from '@/components/deep-work-screen-frames';
import { EnlargedScreen, PartnerCard, PodNotice, ReportDialog, type PartnerLive, type PodAudioControls } from '@/components/deep-work-partner';
import { PodChatPanel } from '@/components/deep-work-pod-chat';
import { CheckInStep, ShareStep, StepCard, SummaryStep } from '@/components/deep-work-steps';
import {
  markPodMessageRemoved,
  mergePodMessage,
  isObserverIdentity,
  POD_CHAT_TOPIC,
  type PodChatEvent,
  type PodChatMessageView,
} from '@/app/lib/deep-work/pod-chat-shared';

const FRAMES_PER_CHECK = 6;
const HEADPHONE_HINT_KEY = 'dw-headphone-hint-seen';
const hiddenKey = (sessionId: string) => `dw-hidden-${sessionId}`;

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // private window or blocked storage: the setting just won't stick
  }
}

/** Chat text with https links made clickable (the host's opener links the student's notes doc). */
function Linkified({ text, light }: { text: string; light: boolean }) {
  const parts = text.split(/(https:\/\/[^\s]+)/g);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <a
            key={i}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className={`underline break-all ${light ? 'text-white' : 'text-electric-blue'}`}
          >
            {part}
          </a>
        ) : (
          part
        )
      )}
    </>
  );
}

function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m left` : `${minutes}m left`;
}

function pacificTime(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

async function readJson(res: Response) {
  const data = await res.json().catch(() => ({}));
  return data as Partial<DeepWorkSessionPayload> & { error?: string };
}

/** Publish the screen into a room, with a small 3 fps layer for the partner's tile. */
async function publishScreen(room: Room, track: LocalVideoTrack) {
  if (room.localParticipant.getTrackPublication(Track.Source.ScreenShare)) return;
  await room.localParticipant.publishTrack(track, {
    source: Track.Source.ScreenShare,
    simulcast: true,
    screenShareSimulcastLayers: [ScreenSharePresets.h360fps3],
  });
}

/**
 * The Deep Work room: your partner and your screen on the left, the AI host's chat on the
 * right. Once paired, the page stays in the pod's LiveKit room for the whole session so it
 * can show the partner's screen; before that it connects to the session's own room only
 * while sharing. The screen track lives outside the room, so moving rooms never re-asks.
 */
export default function DeepWorkRoom({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<DeepWorkSessionPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  /** After the plan is saved, step 2 shrinks to the plan; the student can reopen the chat */
  const [planChatOpen, setPlanChatOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [sharing, setSharing] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const roomRef = useRef<Room | null>(null);
  // Which room roomRef is: the pod's LiveKit room name, or 'own' for the session's room.
  const roomKeyRef = useRef<string | null>(null);
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const [roomVersion, setRoomVersion] = useState(0);
  const screenTrackRef = useRef<LocalVideoTrack | null>(null);
  // The browser failed to start the last capture (e.g. "Timeout starting video source" on an
  // entire screen): the next try asks for no size or frame rate.
  const shareStartFailedRef = useRef(false);
  const sharingRef = useRef(false);

  // Pods: the partner and their live screen.
  const [pod, setPod] = useState<DeepWorkPodPayload | null>(null);
  const [partnerLive, setPartnerLive] = useState<Record<string, PartnerLive>>({});
  const [enlarged, setEnlarged] = useState<string | null>(null);
  const [noticeBusy, setNoticeBusy] = useState(false);

  // Pod audio: mic off on join, partner audio on. "Mute room" and "Hide" only change what you hear and see.
  const micTrackRef = useRef<LocalAudioTrack | null>(null);
  const micWantedRef = useRef(false); // kept across room moves and reconnects
  const [micOn, setMicOn] = useState(false);
  const [micBusy, setMicBusy] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [roomMuted, setRoomMuted] = useState(false);
  const roomMutedRef = useRef(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [headphoneHint, setHeadphoneHint] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]);
  const [instructorHere, setInstructorHere] = useState(false);
  const hiddenRef = useRef<string[]>([]);
  const audioElsRef = useRef<Set<HTMLMediaElement>>(new Set());

  // Chat tabs: the private AI host chat, and pod chat with the partner.
  const [chatTab, setChatTab] = useState<'host' | 'pod'>('host');
  const chatTabRef = useRef<'host' | 'pod'>('host');
  const [podMessages, setPodMessages] = useState<PodChatMessageView[]>([]);
  const [podUnread, setPodUnread] = useState(false);
  const youRef = useRef<string | null>(null);
  const podChatEventRef = useRef<(event: PodChatEvent) => void>(() => {});
  const [reporting, setReporting] = useState<{ identity: string; message: PodChatMessageView | null } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const autoEndSent = useRef(false);

  // Screen checks: frames stay in memory only and are dropped after each check.
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const framesRef = useRef<CapturedFrame[]>([]);
  const lastCaptureRef = useRef(0);
  const checkInFlightRef = useRef(false);
  const dataRef = useRef<DeepWorkSessionPayload | null>(null);
  const [choiceBusy, setChoiceBusy] = useState(false);

  const apply = useCallback((payload: Partial<DeepWorkSessionPayload>) => {
    if (payload.session && payload.messages) {
      dataRef.current = payload as DeepWorkSessionPayload;
      setData(payload as DeepWorkSessionPayload);
    }
  }, []);

  const reload = useCallback(async () => {
    const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}`);
    if (res.ok) apply(await readJson(res));
  }, [sessionId, apply]);

  const postShareAction = useCallback(
    async (action: 'started' | 'stopped' | 'keep' | 'turn_off') => {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/screen-share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, at: Date.now() }),
      });
      const payload = await readJson(res);
      apply(payload);
      if (!res.ok) throw new Error(payload.error || 'Could not update screen sharing.');
    },
    [sessionId, apply]
  );

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}`)
      .then(async (res) => {
        const payload = await readJson(res);
        if (!res.ok) throw new Error(payload.error || 'Could not load this session.');
        if (!cancelled) apply(payload);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Could not load this session.');
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, apply]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [data?.messages.length, sending]);

  const stopSharing = useCallback(
    async (notifyServer = true) => {
      const track = screenTrackRef.current;
      screenTrackRef.current = null;
      sharingRef.current = false;
      trackRef.current = null;
      framesRef.current = [];
      setSharing(false);
      if (videoRef.current) videoRef.current.srcObject = null;
      if (!track) return;
      const room = roomRef.current;
      if (room) await room.localParticipant.unpublishTrack(track, true).catch(() => {});
      track.stop();
      if (notifyServer) await postShareAction('stopped').catch(() => {});
    },
    [postShareAction]
  );

  // Tell the server sharing stopped when the page closes (a beacon still goes out while
  // the page unloads), and leave the room.
  useEffect(() => {
    const onPageHide = () => {
      if (!sharingRef.current) return;
      navigator.sendBeacon(
        `/api/deep-work/sessions/${encodeURIComponent(sessionId)}/screen-share`,
        new Blob([JSON.stringify({ action: 'stopped', at: Date.now() })], { type: 'application/json' })
      );
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      void roomRef.current?.disconnect();
      screenTrackRef.current?.stop();
    };
  }, [sessionId]);

  const phase = data?.session.phase;
  const finished = phase === 'done';

  useEffect(() => {
    if (finished && screenTrackRef.current) void stopSharing(false);
  }, [finished, stopSharing]);

  // The pod: checked every 20 seconds while the session is open. The check is also what
  // pairs students at the start and adds the odd one out to a pair at 10 minutes.
  const loadPod = useCallback(async () => {
    const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/pod`);
    if (res.ok) setPod((await res.json()) as DeepWorkPodPayload);
  }, [sessionId]);
  const sessionStatus = data?.session.status;
  const livekitOn = data?.livekitConfigured ?? false;

  const switchChatTab = useCallback((tab: 'host' | 'pod') => {
    chatTabRef.current = tab;
    setChatTab(tab);
    if (tab === 'pod') setPodUnread(false);
  }, []);

  /** Add messages to the Pod tab; a dot shows on the tab for partners' new messages. */
  const addPodMessages = useCallback((incoming: PodChatMessageView[]) => {
    setPodMessages((prev) => {
      let next = prev;
      for (const m of incoming) next = mergePodMessage(next, m);
      const fresh = next.length > prev.length && next.slice(prev.length).some((m) => m.authorIdentity !== youRef.current);
      if (fresh && chatTabRef.current !== 'pod') setPodUnread(true);
      return next;
    });
  }, []);

  // Pod chat arrives by LiveKit push; the 20-second reload is the fallback.
  const loadPodMessages = useCallback(async () => {
    const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/pod/messages`);
    if (!res.ok) return;
    const body = (await res.json()) as { messages: PodChatMessageView[] };
    const removed = new Set(body.messages.filter((m) => m.removed).map((m) => m.id));
    if (removed.size > 0) setPodMessages((prev) => prev.map((m) => (removed.has(m.id) ? { ...m, content: null, removed: true } : m)));
    addPodMessages(body.messages);
  }, [sessionId, addPodMessages]);

  podChatEventRef.current = (event: PodChatEvent) => {
    if (event.type === 'message') addPodMessages([event.message]);
    else setPodMessages((prev) => markPodMessageRemoved(prev, event.messageId));
  };

  useEffect(() => {
    if (!livekitOn || !sessionStatus || sessionStatus === 'COMPLETED') return;
    const refresh = async () => {
      await loadPod();
      await loadPodMessages();
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(timer);
  }, [livekitOn, sessionStatus, loadPod, loadPodMessages]);

  useEffect(() => {
    youRef.current = pod?.you ?? null;
  }, [pod?.you]);

  // A new pod (paired, or moved into a trio) starts a new chat.
  const podRoom = pod?.room ?? null;
  useEffect(() => {
    setPodMessages([]);
    setPodUnread(false);
    if (podRoom) void loadPodMessages();
  }, [podRoom, loadPodMessages]);

  async function sendPodMessage(content: string) {
    const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/pod/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    const body = (await res.json().catch(() => ({}))) as { message?: PodChatMessageView; error?: string };
    if (!res.ok || !body.message) throw new Error(body.error || 'Could not send your message.');
    addPodMessages([body.message]);
  }

  async function sendReport(reason: string) {
    if (!reporting) return;
    const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/pod/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reportedIdentity: reporting.identity,
        messageId: reporting.message?.id ?? null,
        reason: reason || null,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(body.error || 'Could not send the report.');
  }

  async function acceptPodNotice() {
    setNoticeBusy(true);
    try {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/pod`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noticeSeen: true }),
      });
      if (res.ok) setPod((await res.json()) as DeepWorkPodPayload);
    } finally {
      setNoticeBusy(false);
    }
  }

  /** Re-read who is in the room, their screens and mics; apply Hide and Mute room. */
  const refreshLive = useCallback((room: Room) => {
    const live: Record<string, PartnerLive> = {};
    let observer = false;
    room.remoteParticipants.forEach((participant) => {
      // An instructor who dropped in: always audible (Mute room is for partners), not a partner tile.
      if (isObserverIdentity(participant.identity)) {
        participant.setVolume(1, Track.Source.Microphone);
        observer = true;
        return;
      }
      participant.setVolume(roomMutedRef.current ? 0 : 1, Track.Source.Microphone);
      const hide = hiddenRef.current.includes(participant.identity);
      for (const source of [Track.Source.ScreenShare, Track.Source.Microphone]) {
        const p = participant.getTrackPublication(source);
        if (p && p.isDesired === hide) p.setSubscribed(!hide);
      }
      const pub = participant.getTrackPublication(Track.Source.ScreenShare);
      const screen = !hide && pub?.isSubscribed && pub.videoTrack ? (pub.videoTrack as RemoteVideoTrack) : null;
      live[participant.identity] = {
        connected: true,
        screen,
        micOn: participant.isMicrophoneEnabled,
        speaking: participant.isSpeaking,
      };
    });
    setPartnerLive(live);
    setInstructorHere(observer);
    setLocalSpeaking(room.localParticipant.isSpeaking && Boolean(micTrackRef.current));
  }, []);

  /** Publish the mic into the room. False if the browser refused it. */
  const publishMic = useCallback(async (room: Room) => {
    try {
      const track = await createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
      if (roomRef.current !== room) {
        track.stop();
        return false;
      }
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
      micTrackRef.current = track;
      setMicOn(true);
      setMicError(null);
      return true;
    } catch (err) {
      console.error('Deep Work mic failed', err);
      micWantedRef.current = false;
      setMicOn(false);
      setMicError('Could not turn on your mic. Check that the browser is allowed to use it.');
      return false;
    }
  }, []);

  const unpublishMic = useCallback(async (room: Room | null) => {
    const track = micTrackRef.current;
    micTrackRef.current = null;
    setMicOn(false);
    setLocalSpeaking(false);
    if (!track) return;
    if (room) await room.localParticipant.unpublishTrack(track, true).catch(() => {});
    track.stop();
  }, []);

  const leaveRoom = useCallback(async () => {
    const room = roomRef.current;
    roomRef.current = null;
    roomKeyRef.current = null;
    setPartnerLive({});
    setInstructorHere(false);
    setEnlarged(null);
    audioElsRef.current.forEach((el) => el.remove());
    audioElsRef.current.clear();
    await unpublishMic(room);
    if (!room) return;
    // Keep the screen track alive: it moves to the next room.
    const track = screenTrackRef.current;
    if (track) await room.localParticipant.unpublishTrack(track, false).catch(() => {});
    await room.disconnect(false);
  }, [unpublishMic]);

  /** Connect to the room we should be in (one change at a time), publishing the screen if sharing. */
  const syncRoom = useCallback(
    (desiredKey: string | null) => {
      syncChainRef.current = syncChainRef.current
        .then(async () => {
          if (roomKeyRef.current === desiredKey && (desiredKey === null || roomRef.current)) return;
          await leaveRoom();
          if (!desiredKey) return;
          try {
            const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/token`, { method: 'POST' });
            const body = (await res.json().catch(() => ({}))) as { token?: string; url?: string; error?: string };
            if (!res.ok || !body.token || !body.url) throw new Error(body.error || 'Could not connect to the room.');
            const room = new Room({ adaptiveStream: true, dynacast: true });
            const update = () => refreshLive(room);
            room
              .on(RoomEvent.ParticipantConnected, update)
              .on(RoomEvent.ParticipantDisconnected, update)
              .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
                if (track.kind === Track.Kind.Audio && roomRef.current === room) {
                  const el = track.attach();
                  el.style.display = 'none';
                  document.body.appendChild(el);
                  audioElsRef.current.add(el);
                }
                update();
              })
              .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
                track.detach().forEach((el) => {
                  el.remove();
                  audioElsRef.current.delete(el);
                });
                update();
              })
              .on(RoomEvent.TrackPublished, update)
              .on(RoomEvent.TrackUnpublished, update)
              .on(RoomEvent.TrackMuted, (publication, participant) => {
                // An instructor muted this student's mic from the Rooms view.
                if (participant === room.localParticipant && publication.source === Track.Source.Microphone) {
                  micWantedRef.current = false;
                  void unpublishMic(room);
                  setMicError('An instructor muted your mic. You can unmute again when you need to.');
                }
                update();
              })
              .on(RoomEvent.TrackUnmuted, update)
              .on(RoomEvent.ActiveSpeakersChanged, update)
              .on(RoomEvent.AudioPlaybackStatusChanged, () => setAudioBlocked(!room.canPlaybackAudio))
              .on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
                if (topic !== POD_CHAT_TOPIC) return;
                try {
                  podChatEventRef.current(JSON.parse(new TextDecoder().decode(payload)) as PodChatEvent);
                } catch {
                  // ignore malformed packets
                }
              })
              .on(RoomEvent.Disconnected, () => {
                if (roomRef.current !== room) return;
                roomRef.current = null;
                roomKeyRef.current = null;
                setPartnerLive({});
                audioElsRef.current.forEach((el) => el.remove());
                audioElsRef.current.clear();
                void unpublishMic(null);
                setInstructorHere(false);
                // Re-read the pod first: an instructor may have moved this student out of it.
                void loadPod()
                  .catch(() => {})
                  .finally(() => setRoomVersion((v) => v + 1)); // reconnect
              });
            await room.connect(body.url, body.token);
            roomRef.current = room;
            roomKeyRef.current = desiredKey;
            const track = screenTrackRef.current;
            if (track) await publishScreen(room, track);
            // The mic only goes to a pod room, and comes back on after a move or reconnect.
            if (micWantedRef.current && desiredKey !== 'own') await publishMic(room);
            setAudioBlocked(!room.canPlaybackAudio);
            update();
          } catch (err) {
            console.error('Deep Work room connection failed', err);
            setShareError(err instanceof Error ? err.message : 'Could not connect to the room.');
            setTimeout(() => setRoomVersion((v) => v + 1), 10_000); // try again
          }
        })
        .catch(() => {});
      return syncChainRef.current;
    },
    [sessionId, leaveRoom, refreshLive, publishMic, unpublishMic, loadPod]
  );

  // Partners this student hid, remembered for this session in this browser.
  useEffect(() => {
    try {
      const saved = JSON.parse(readStorage(hiddenKey(sessionId)) ?? '[]') as unknown;
      if (Array.isArray(saved)) {
        const ids = saved.filter((id): id is string => typeof id === 'string');
        hiddenRef.current = ids;
        setHidden(ids);
      }
    } catch {
      // ignore a bad saved value
    }
  }, [sessionId]);

  const toggleHide = useCallback(
    (identity: string) => {
      const next = hiddenRef.current.includes(identity)
        ? hiddenRef.current.filter((id) => id !== identity)
        : [...hiddenRef.current, identity];
      hiddenRef.current = next;
      setHidden(next);
      writeStorage(hiddenKey(sessionId), JSON.stringify(next));
      if (enlarged === identity) setEnlarged(null);
      if (roomRef.current) refreshLive(roomRef.current);
    },
    [sessionId, refreshLive, enlarged]
  );

  async function toggleMic() {
    const room = roomRef.current;
    if (micBusy) return;
    setMicBusy(true);
    try {
      if (micTrackRef.current) {
        micWantedRef.current = false;
        await unpublishMic(room);
        return;
      }
      if (!room || roomKeyRef.current === 'own') {
        setMicError('Connecting to your partner. Try again in a moment.');
        return;
      }
      micWantedRef.current = true;
      if ((await publishMic(room)) && !readStorage(HEADPHONE_HINT_KEY)) setHeadphoneHint(true);
    } finally {
      setMicBusy(false);
    }
  }

  function toggleRoomMute() {
    roomMutedRef.current = !roomMutedRef.current;
    setRoomMuted(roomMutedRef.current);
    if (roomRef.current) refreshLive(roomRef.current);
  }

  function enableAudio() {
    const room = roomRef.current;
    if (!room) return;
    room
      .startAudio()
      .then(() => setAudioBlocked(!room.canPlaybackAudio))
      .catch(() => {});
  }

  const audioControls: PodAudioControls = {
    micOn,
    micBusy,
    micError,
    speaking: localSpeaking,
    onToggleMic: () => void toggleMic(),
    roomMuted,
    onToggleRoomMute: toggleRoomMute,
    audioBlocked,
    onEnableAudio: enableAudio,
    headphoneHint,
    onDismissHint: () => {
      setHeadphoneHint(false);
      writeStorage(HEADPHONE_HINT_KEY, '1');
    },
    hidden,
    onToggleHide: toggleHide,
  };

  // Paired: stay in the pod's room. Not paired: the session's own room, only while sharing.
  const desiredRoomKey = finished || !livekitOn ? null : (pod?.room ?? (sharing ? 'own' : null));
  useEffect(() => {
    void syncRoom(desiredRoomKey);
  }, [desiredRoomKey, roomVersion, syncRoom]);

  const enlarge = useCallback((identity: string) => setEnlarged(identity), []);
  const closeEnlarged = useCallback(() => setEnlarged(null), []);

  async function startSharing() {
    unlockAlertSound(); // this click lets the off-track alert play later
    setShareBusy(true);
    setShareError(null);
    let track: LocalVideoTrack | undefined;
    try {
      const tracks = await createLocalScreenTracks({
        audio: false,
        resolution: screenCaptureResolution(shareStartFailedRef.current),
      });
      track = tracks.find((t): t is LocalVideoTrack => t.kind === Track.Kind.Video);
      tracks.filter((t) => t !== track).forEach((t) => t.stop());
      if (!track) throw new Error('Screen sharing was cancelled.');
      shareStartFailedRef.current = false;
      const screen = track;
      // The browser's own "Stop sharing" bar ends the track.
      screen.on(TrackEvent.Ended, () => {
        if (screenTrackRef.current === screen) void stopSharing();
      });
      if (videoRef.current) screen.attach(videoRef.current);
      trackRef.current = screen.mediaStreamTrack;
      framesRef.current = [];
      lastCaptureRef.current = 0;
      screenTrackRef.current = screen;
      sharingRef.current = true;
      setSharing(true);
      // Already in the pod's room: publish now. Otherwise the room effect connects and publishes.
      const room = roomRef.current;
      if (room) await publishScreen(room, screen);
      await postShareAction('started');
    } catch (err) {
      if (track && screenTrackRef.current !== track) track.stop();
      if (isVideoSourceStartError(err)) {
        shareStartFailedRef.current = true;
        console.error('Screen capture failed to start', err);
      }
      setShareError(shareErrorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  // Every few seconds while sharing: keep a frame every frameIntervalMs (at most 6), and
  // when the server's nextScreenCheckAt has passed, send them as one contact sheet.
  const runScreenCheck = useCallback(async () => {
    if (checkInFlightRef.current) return;
    const frames = framesRef.current;
    const image = buildContactSheet(frames);
    if (!image) return;
    checkInFlightRef.current = true;
    try {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/screen-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, frameTimes: frames.map((f) => f.capturedAt.toISOString()) }),
      });
      const payload = await readJson(res);
      framesRef.current = [];
      if (res.ok) {
        apply(payload);
        if ((payload as { onTrack?: boolean }).onTrack === false) playDriftAlarm();
      }
      else await reload(); // e.g. another tab already ran it: pick up the new schedule
    } catch (err) {
      console.error('Screen check failed', err);
    } finally {
      checkInFlightRef.current = false;
    }
  }, [sessionId, apply, reload]);

  useEffect(() => {
    if (!sharing || !data) return;
    const { frameIntervalMs } = data.screenCheck;
    const tickMs = Math.max(5_000, Math.min(30_000, Math.floor(frameIntervalMs / 2)));
    const tick = async () => {
      const current = dataRef.current;
      if (!current || current.session.status !== 'ACTIVE' || checkInFlightRef.current) return;
      const t = Date.now();
      const next = current.session.nextScreenCheckAt ? Date.parse(current.session.nextScreenCheckAt) : null;
      const due = next !== null && t >= next;
      const sinceLast = t - lastCaptureRef.current;
      if (sinceLast >= frameIntervalMs || (due && sinceLast > 15_000)) {
        const frame = await captureFrame(trackRef.current, videoRef.current);
        if (frame) {
          lastCaptureRef.current = t;
          framesRef.current = [...framesRef.current, frame].slice(-FRAMES_PER_CHECK);
        }
      }
      if (due && framesRef.current.length > 0) await runScreenCheck();
    };
    void tick();
    const timer = setInterval(() => void tick(), tickMs);
    return () => clearInterval(timer);
    // Restart only when sharing toggles or the interval changes, not on every chat update.
  }, [sharing, data?.screenCheck.frameIntervalMs, runScreenCheck]);

  async function answerShareChoice(action: 'keep' | 'turn_off') {
    setChoiceBusy(true);
    setChatError(null);
    try {
      await postShareAction(action);
      if (action === 'turn_off') await stopSharing(false);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Could not update screen sharing.');
    } finally {
      setChoiceBusy(false);
    }
  }

  // Sound needs a click first: any click on the page unlocks the chime for later.
  useEffect(() => {
    const unlock = () => unlockAlertSound();
    document.addEventListener('pointerdown', unlock);
    return () => document.removeEventListener('pointerdown', unlock);
  }, []);

  // Chime once if they still haven't shared 5 minutes after saving their plan, and once more
  // each time they stop sharing during the first 30 minutes. The Join click on the Overview
  // tab usually lets sound play here; after a page reload, a click on the page does.
  const shareReminderPlayed = useRef<string | null>(null);
  const shareReminderKey = data?.session.screenShareStoppedAt ?? 'plan';
  const reminderDelay = data ? shareReminderDelayMs(data.session, sharing, Date.now(), data.shareReminderMs) : null;
  useEffect(() => {
    unlockAlertSound();
  }, []);
  useEffect(() => {
    if (reminderDelay === null || shareReminderPlayed.current === shareReminderKey) return;
    const timer = setTimeout(() => {
      const current = dataRef.current;
      if (current && shareReminderDelayMs(current.session, sharingRef.current, Date.now(), current.shareReminderMs) !== null) {
        shareReminderPlayed.current = shareReminderKey;
        playDriftAlarm();
      }
    }, reminderDelay);
    return () => clearTimeout(timer);
  }, [reminderDelay === null, sharing, shareReminderKey]); // reschedule only when it starts/stops applying or they stop again

  // Chime when the host asks for the summary (End clicked, or time ran out).
  const lastStatusRef = useRef<string | null>(null);
  const status = data?.session.status ?? null;
  useEffect(() => {
    if (lastStatusRef.current === 'ACTIVE' && status === 'WRAPPING_UP') playEndFanfare();
    lastStatusRef.current = status;
  }, [status]);

  const endSession = useCallback(async () => {
    setEnding(true);
    setChatError(null);
    try {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/end`, { method: 'POST' });
      const payload = await readJson(res);
      if (!res.ok) throw new Error(payload.error || 'Could not end the session.');
      apply(payload);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Could not end the session.');
    } finally {
      setEnding(false);
    }
  }, [sessionId, apply]);

  // 5 minutes before the end, step 4 opens: the host asks for the summary on its own.
  const remainingMs = data ? Date.parse(data.session.scheduledEnd) - now : 0;
  const wrapUpInMs = data ? wrapUpStartsAt(data.session.scheduledEnd) - now : 0;
  useEffect(() => {
    if (data?.session.status === 'ACTIVE' && wrapUpInMs <= 0 && !autoEndSent.current) {
      autoEndSent.current = true;
      void endSession();
    }
  }, [data?.session.status, wrapUpInMs, endSession]);

  // Step 1: tick "We checked in".
  const [checkInBusy, setCheckInBusy] = useState(false);
  const [checkInError, setCheckInError] = useState<string | null>(null);
  const checkIn = useCallback(async () => {
    setCheckInBusy(true);
    setCheckInError(null);
    try {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/check-in`, { method: 'POST' });
      const payload = await readJson(res);
      if (!res.ok) throw new Error(payload.error || 'Could not save your check-in.');
      apply(payload);
    } catch (err) {
      setCheckInError(err instanceof Error ? err.message : 'Could not save your check-in.');
    } finally {
      setCheckInBusy(false);
    }
  }, [sessionId, apply]);

  async function sendMessage(event: React.FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setChatError(null);
    try {
      const res = await fetch(`/api/deep-work/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      const payload = await readJson(res);
      apply(payload);
      // 502 means the message was saved but the host didn't answer; don't keep a copy to resend.
      if (res.ok || res.status === 502) setDraft('');
      if (!res.ok) throw new Error(payload.error || 'Could not send your message.');
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Could not send your message.');
    } finally {
      setSending(false);
    }
  }

  if (loadError) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-16 text-center">
        <p className="text-gray-700">{loadError}</p>
        <Link href="/dashboard" className="inline-block mt-4 text-electric-blue font-semibold">
          Back to dashboard
        </Link>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center justify-center py-32">
        <Loader2 className="h-10 w-10 animate-spin text-electric-blue" />
      </div>
    );
  }

  const { session, messages, livekitConfigured } = data;
  const steps = sessionSteps(session);
  const withPartner = pod?.state === 'paired';
  // Step 2 is the AI host chat until the plan is saved, then just the plan (the chat can be
  // reopened). From wrap-up on, the chat moves to step 4 for the summary.
  const chatState = steps.plan === 'locked' && session.status !== 'ACTIVE' ? 'done' : steps.plan;
  const shareState = !livekitConfigured && steps.plan === 'done' ? 'done' : steps.share;
  const inSummary = session.status !== 'ACTIVE';
  const showPlanChat = !inSummary && (chatState === 'current' || (chatState === 'done' && planChatOpen));
  const wrapUpMs = session.wrapUpAt ? Date.parse(session.wrapUpAt) - 1000 : null;
  const planMessages = wrapUpMs === null ? messages : messages.filter((m) => Date.parse(m.createdAt) < wrapUpMs);
  const summaryMessages = wrapUpMs === null ? [] : messages.filter((m) => Date.parse(m.createdAt) >= wrapUpMs);
  const lastHostMessage = [...messages].reverse().find((m) => m.role === 'AI') ?? null;
  const podChatPanel = (
    <PodChatPanel
      messages={podMessages}
      you={pod?.you ?? ''}
      paired={pod?.state === 'paired' || instructorHere}
      canSend={!finished}
      onSend={sendPodMessage}
      onReport={(message) => setReporting({ identity: message.authorIdentity, message })}
      hidden={hidden}
    />
  );
  const hostChat = (list: typeof messages, withRef: boolean) => (
    <>
            <div className="flex-1 overflow-y-auto show-scrollbar px-4 py-3 space-y-3">
              {list.map((m) => (
                <div key={m.id} className={`flex ${m.role === 'STUDENT' ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`max-w-[85%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap ${
                      m.role === 'STUDENT' ? 'bg-electric-blue text-white' : 'bg-gray-100 text-gray-900'
                    }`}
                  >
                    <Linkified text={m.content} light={m.role === 'STUDENT'} />
                  </div>
                </div>
              ))}
              {sending && (
                <div className="flex justify-start">
                  <div className="rounded-lg px-3 py-2 bg-gray-100 text-gray-500 text-sm inline-flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Thinking…
                  </div>
                </div>
              )}
              {withRef && <div ref={chatEndRef} />}
            </div>
            {chatError && (
              <p className="mx-4 mb-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{chatError}</p>
            )}
            {finished ? (
              <div className="border-t border-gray-200 px-4 py-3 text-sm text-gray-600">
                Session finished. Nice work.{' '}
                <Link href="/dashboard" className="font-semibold text-electric-blue">
                  Back to dashboard
                </Link>
              </div>
            ) : (
              <form onSubmit={sendMessage} className="border-t border-gray-200 p-3 flex items-end gap-2">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                  maxLength={MAX_STUDENT_MESSAGE_CHARS}
                  rows={2}
                  placeholder={placeholder}
                  disabled={sending}
                  className="flex-1 resize-none rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-electric-blue focus:ring-electric-blue"
                />
                <button
                  type="submit"
                  disabled={sending || !draft.trim()}
                  aria-label="Send"
                  className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
            )}
    </>
  );
  const placeholder =
    phase === 'planning'
      ? 'What will you get done this session?'
      : phase === 'summary'
        ? 'What did you get done?'
        : 'Message your Deep Work host';

  return (
    <div className="min-h-[calc(100dvh-var(--navbar-height))] bg-gray-50">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/dashboard" className="text-gray-500 hover:text-gray-900" aria-label="Back to dashboard">
              <ArrowLeft className="w-5 h-5" />
            </Link>
            <Brain className="w-6 h-6 text-electric-blue shrink-0" />
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-gray-900 truncate">Deep Work: {session.label}</h1>
              <p className="text-sm text-gray-500">
                {pacificTime(session.scheduledStart)} to {pacificTime(session.scheduledEnd)} PT
                {session.status === 'ACTIVE' && <> · {formatRemaining(remainingMs)}</>}
                {session.status === 'WRAPPING_UP' && <> · Wrapping up</>}
                {finished && <> · Finished</>}
              </p>
            </div>
          </div>
          {session.status === 'ACTIVE' && (
            <button
              type="button"
              onClick={endSession}
              disabled={ending}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold border border-gray-300 bg-white text-gray-800 hover:bg-gray-100 disabled:opacity-50"
            >
              {ending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Square className="w-4 h-4" />}
              End session
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_400px] gap-4">
          <div className="flex flex-col gap-4 min-w-0">
          {pod && !finished && <PartnerCard
              pod={pod}
              live={partnerLive}
              onEnlarge={enlarge}
              onReport={(identity) => setReporting({ identity, message: null })}
              audio={audioControls}
              instructorHere={instructorHere}
              chat={{
                open: chatTab === 'pod',
                unread: podUnread,
                onToggle: () => switchChatTab(chatTab === 'pod' ? 'host' : 'pod'),
                panel: podChatPanel,
              }}
            />}
          {pod?.removedByInstructor && !finished && (
            <p className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700">
              An instructor moved you to work on your own for the rest of this session. Your AI host is still here.
            </p>
          )}
          <section className="bg-white border border-gray-200 rounded-lg p-4 flex flex-col flex-1 min-h-[320px]">
            <div className="flex items-center justify-between gap-3 mb-3">
              <h2 className="font-semibold text-gray-900">Your screen</h2>
              {!finished &&
                livekitConfigured &&
                (sharing ? (
                  <button
                    type="button"
                    onClick={() => void stopSharing(true)}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-semibold border border-gray-300 hover:bg-gray-100"
                  >
                    <MonitorX className="w-4 h-4" /> Stop sharing
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={startSharing}
                    disabled={shareBusy}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {shareBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <MonitorUp className="w-4 h-4" />}
                    Share screen
                  </button>
                ))}
            </div>
            {shareError && !finished && (
              <p className="mb-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">{shareError}</p>
            )}
            <div className="relative flex-1 rounded-lg bg-gray-900 overflow-hidden flex items-center justify-center">
              <video ref={videoRef} autoPlay muted playsInline className={`w-full h-full object-contain ${sharing ? '' : 'hidden'}`} />
              {!sharing && (
                <p className="px-6 text-center text-sm text-gray-300">
                  {finished
                    ? 'This session is finished.'
                    : livekitConfigured
                      ? pod?.enabled
                        ? 'Share your screen so your session is accountable. Your partner sees it as a small tile, and every 30 minutes the host looks at a few snapshots to see how your plan is going. Snapshots are never saved, and nothing is recorded.'
                        : 'Share your screen so your session is accountable. Every 30 minutes the host looks at a few snapshots to see how your plan is going. Snapshots are never saved, and nothing is recorded.'
                      : 'Screen sharing is not set up on this server yet. You can still work with the host in the chat.'}
                </p>
              )}
            </div>
          </section>
          </div>

          <div className="flex flex-col gap-3 lg:h-[calc(100dvh-var(--navbar-height)-120px)] min-h-0">
            <StepCard
              n={1}
              title="Check in with your partner"
              state={steps.checkIn}
              lockedNote="Skipped"
              doneNote={session.checkInSkipped ? 'Skipped' : 'Checked in'}
            >
              <CheckInStep
                pod={pod}
                scheduledStart={session.scheduledStart}
                now={now}
                busy={checkInBusy}
                error={checkInError}
                onCheckIn={() => void checkIn()}
              />
            </StepCard>
            <StepCard
              n={2}
              title="Plan with your AI host"
              state={chatState}
              lockedNote="Unlocks after step 1"
              doneNote={showPlanChat ? null : 'Plan saved'}
              keepOpen
              grow={showPlanChat}
            >
            {showPlanChat ? (
              hostChat(planMessages, true)
            ) : (
              chatState === 'done' && (
                <div className="px-4 py-3 text-sm space-y-2">
                  <p>
                    <span className="font-semibold text-gray-900">Your plan:</span>{' '}
                    <span className="text-gray-700">{session.plan ?? 'No plan was set.'}</span>
                  </p>
                </div>
              )
            )}
            {chatState === 'done' && !inSummary && (
              <button
                type="button"
                onClick={() => setPlanChatOpen((o) => !o)}
                className="mx-4 mb-3 inline-flex items-center gap-1 self-start text-xs font-semibold text-electric-blue hover:underline"
              >
                {planChatOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                {planChatOpen ? 'Hide the chat' : 'Change your plan or message your host'}
              </button>
            )}
            </StepCard>
            <StepCard
              n={3}
              title="Share your screen"
              state={shareState}
              lockedNote="Unlocks after your plan"
              doneNote={!livekitConfigured ? 'Not set up on this server' : sharing ? 'Sharing' : 'Shared'}
              keepOpen={session.pendingShareChoice && session.status === 'ACTIVE'}
            >
              {shareState === 'current' && (
                <ShareStep sharing={sharing} busy={shareBusy} withPartner={withPartner} onShare={() => void startSharing()} />
              )}
              {session.pendingShareChoice && session.status === 'ACTIVE' && (
                <div className="px-4 py-3 space-y-2">
                  {lastHostMessage && (
                    <div className="rounded-lg px-3 py-2 bg-gray-100 text-gray-900 text-sm whitespace-pre-wrap">
                      <Linkified text={lastHostMessage.content} light={false} />
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => answerShareChoice('keep')}
                      disabled={choiceBusy}
                      className="px-3 py-1.5 rounded-lg text-sm font-semibold bg-electric-blue text-white hover:opacity-90 disabled:opacity-50"
                    >
                      Keep sharing for another {Math.round(data.screenCheck.checkIntervalMs / 60_000)} minutes
                    </button>
                    <button
                      type="button"
                      onClick={() => answerShareChoice('turn_off')}
                      disabled={choiceBusy}
                      className="px-3 py-1.5 rounded-lg text-sm font-semibold border border-gray-300 hover:bg-gray-100 disabled:opacity-50"
                    >
                      Turn screen sharing off
                    </button>
                  </div>
                </div>
              )}
            </StepCard>
            <StepCard
              n={4}
              title="Summary"
              state={steps.summary}
              lockedNote={`Opens at ${pacificTime(new Date(wrapUpStartsAt(session.scheduledEnd)).toISOString())} PT`}
              doneNote="Summary saved"
              keepOpen
              grow
            >
              <SummaryStep withPartner={withPartner} done={finished} summary={session.summary} />
              {inSummary && hostChat(summaryMessages, true)}
            </StepCard>
          </div>
        </div>
      </div>
      {enlarged && (
        <EnlargedScreen
          name={pod?.partners.find((p) => p.identity === enlarged)?.name ?? 'Your partner'}
          track={partnerLive[enlarged]?.screen ?? null}
          onClose={closeEnlarged}
        />
      )}
      {pod?.enabled && !pod.noticeSeen && !finished && <PodNotice busy={noticeBusy} onAccept={acceptPodNotice} />}
      {reporting && (
        <ReportDialog
          name={pod?.partners.find((p) => p.identity === reporting.identity)?.name ?? reporting.message?.authorName ?? 'your partner'}
          messageText={reporting.message?.content ?? null}
          onSubmit={sendReport}
          onClose={() => setReporting(null)}
        />
      )}
    </div>
  );
}
