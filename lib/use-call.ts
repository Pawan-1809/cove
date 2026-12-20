"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { attachDoc, createRoomDoc, type ChatMessage, type RoomDoc, type TranscriptLine } from "./doc";
import * as sig from "./signal";
import { createSession, newPeerConnection, publishOn, subscribeOn } from "./sfu";
import { startPortraitBlur, startSoftBlur, type BlurMode } from "./portrait-blur";

export type Participant = {
  id: string;
  name: string;
  camOn: boolean;
  micOn: boolean;
  screenOn: boolean;
  isSelf: boolean;
};

export type MinutesPayload = {
  summary: string;
  keyPoints: string[];
  actionItems: { owner: string; task: string }[];
  dates: { what: string; when: string }[];
  decisions: string[];
};

export type CallStatus = "idle" | "joining" | "live" | "error";

const CHUNK_MS = 12000;
const MINUTES_EVERY_MS = 90000;

function randomId() {
  return Math.random().toString(36).slice(2, 10);
}

export type JoinOptions = { mic?: boolean; cam?: boolean; media?: MediaStream | null; peerId?: string };

export function useCall(code: string, name: string, options: JoinOptions = {}) {
  const peerId = useMemo(() => options.peerId ?? randomId(), []);
  // what was chosen before joining: fixed for this mount, read inside effects
  const startMic = useRef(options.mic ?? true);
  const startCam = useRef(options.cam ?? true);
  const handedMedia = useRef<MediaStream | null>(options.media ?? null);
  const [status, setStatus] = useState<CallStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [streams, setStreams] = useState<Record<string, { cam?: MediaStream; screen?: MediaStream }>>({});
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([]);
  const [minutes, setMinutes] = useState<MinutesPayload | null>(null);
  const [minutesBusy, setMinutesBusy] = useState(false);
  const [micOn, setMicOn] = useState(options.mic ?? true);
  const [camOn, setCamOn] = useState(options.cam ?? true);
  const [screenOn, setScreenOn] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [levels, setLevels] = useState<Record<string, number>>({});
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [blurOn, setBlurOn] = useState(false);
  const [blurMode, setBlurMode] = useState<BlurMode>("off");
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  // host actions arrive as writes to my own node, so the client notices them here
  const [removedByHost, setRemovedByHost] = useState(false);
  const [roomClosed, setRoomClosed] = useState(false);
  const [roomMode, setRoomMode] = useState<sig.RoomMode>("open");
  const [waiting, setWaiting] = useState<{ id: string; name: string }[]>([]);
  const muteNonceRef = useRef(0);

  const roomRef = useRef<RoomDoc | null>(null);
  const docLinkRef = useRef<{ setScribe: (v: boolean) => void; destroy: () => void } | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const pubPcRef = useRef<RTCPeerConnection | null>(null);
  const pubSessionRef = useRef<string | null>(null);
  const recvPcRef = useRef<RTCPeerConnection | null>(null);
  const recvSessionRef = useRef<string | null>(null);
  const subscribedRef = useRef<Set<string>>(new Set());
  const midMapRef = useRef<Map<string, { peerId: string; kind: "cam" | "screen" | "mic" }>>(new Map());
  const subChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const recorderRef = useRef<MediaRecorder | null>(null);
  const audioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const levelCtxRef = useRef<AudioContext | null>(null);
  const analysersRef = useRef<Map<string, { analyser: AnalyserNode; data: Uint8Array }>>(new Map());
  const blurRef = useRef<{ stop: () => void; track: MediaStreamTrack } | null>(null);
  const lastLineRef = useRef<string>("");
  const meterRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const minutesAtRef = useRef(0);
  const transcriptLenRef = useRef(0);
  const peersRef = useRef<Record<string, sig.PeerNode>>({});

  const pushTrackToDirectory = useCallback(
    async (trackName: string, sessionId: string, kind: "audio" | "video", on: boolean) => {
      const current = peersRef.current[peerId]?.tracks ?? {};
      const next = { ...current };
      if (on) next[trackName] = { sessionId, trackName, kind };
      else delete next[trackName];
      const patch: Partial<sig.PeerNode> = { tracks: next };
      if (trackName === "camera") patch.camOn = on;
      if (trackName === "mic") patch.micOn = on;
      if (trackName === "screen") patch.screenOn = on;
      await sig.patchPeer(code, peerId, patch);
    },
    [code, peerId],
  );

  /* ---------- media ---------- */

  const ensurePublisher = useCallback(async () => {
    if (pubPcRef.current && pubSessionRef.current) {
      return { pc: pubPcRef.current, sessionId: pubSessionRef.current };
    }
    const pc = newPeerConnection();
    const sessionId = await createSession();
    pubPcRef.current = pc;
    pubSessionRef.current = sessionId;
    return { pc, sessionId };
  }, []);

  const startLocalMedia = useCallback(async () => {
    // the lobby already opened the camera and the mic, so reuse that stream
    // rather than asking for the devices a second time on the way in
    const handed = handedMedia.current;
    handedMedia.current = null;
    const media =
      handed && handed.getTracks().some((t) => t.readyState === "live")
        ? handed
        : await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() =>
            // a camera that is missing or blocked should not keep anyone out
            navigator.mediaDevices.getUserMedia({ audio: true, video: false }),
          );
    localStreamRef.current = media;
    setLocalStream(media);
    const { pc, sessionId } = await ensurePublisher();
    const video = media.getVideoTracks()[0];
    const audio = media.getAudioTracks()[0];
    // join muted or with the camera off if that is what was chosen in the
    // lobby; the track is still published, so it can be switched on inside
    if (video) video.enabled = startCam.current;
    if (audio) audio.enabled = startMic.current;
    const specs = [];
    if (video) {
      pc.addTransceiver(video, { direction: "sendonly", streams: [media] });
      specs.push({ track: video, trackName: "camera" });
    }
    if (audio) {
      pc.addTransceiver(audio, { direction: "sendonly", streams: [media] });
      specs.push({ track: audio, trackName: "mic" });
    }
    await publishOn(sessionId, pc, specs);
    if (video) await pushTrackToDirectory("camera", sessionId, "video", true);
    if (audio) await pushTrackToDirectory("mic", sessionId, "audio", true);
    await sig.patchPeer(code, peerId, {
      camOn: Boolean(video?.enabled),
      micOn: Boolean(audio?.enabled),
    });
  }, [ensurePublisher, pushTrackToDirectory, code, peerId]);

  const stopLocalMedia = useCallback(async () => {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
  }, []);

  /* ---------- receiving ---------- */

  const ensureReceiver = useCallback(async () => {
    if (recvPcRef.current && recvSessionRef.current) {
      return { pc: recvPcRef.current, sessionId: recvSessionRef.current };
    }
    const pc = newPeerConnection();
    pc.addEventListener("track", (ev) => {
      const mid = ev.transceiver.mid;
      const ref = mid ? midMapRef.current.get(mid) : undefined;
      if (!ref) return;
      if (ref.kind === "mic") {
        let el = audioElsRef.current.get(ref.peerId);
        if (!el) {
          el = document.createElement("audio");
          el.autoplay = true;
          audioElsRef.current.set(ref.peerId, el);
        }
        el.srcObject = new MediaStream([ev.track]);
        void el.play().catch(() => {});
        try {
          levelCtxRef.current ??= new AudioContext();
          const ctx = levelCtxRef.current;
          const src = ctx.createMediaStreamSource(new MediaStream([ev.track]));
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          src.connect(analyser);
          analysersRef.current.set(ref.peerId, { analyser, data: new Uint8Array(analyser.fftSize) });
        } catch {
          // no audio graph (a locked-down browser): the spotlight falls back
          // to whoever the room already has
        }
        return;
      }
      setStreams((prev) => ({
        ...prev,
        [ref.peerId]: { ...prev[ref.peerId], [ref.kind === "screen" ? "screen" : "cam"]: new MediaStream([ev.track]) },
      }));
    });
    const sessionId = await createSession();
    recvPcRef.current = pc;
    recvSessionRef.current = sessionId;
    return { pc, sessionId };
  }, []);

  const syncSubscriptions = useCallback(
    (peers: Record<string, sig.PeerNode>) => {
      peersRef.current = peers;
      const wanted: { peerId: string; sessionId: string; trackName: string; kind: "cam" | "screen" | "mic" }[] = [];
      for (const [id, node] of Object.entries(peers)) {
        if (id === peerId) continue;
        for (const [key, ref] of Object.entries(node.tracks ?? {})) {
          const subKey = `${id}/${key}/${ref.sessionId}`;
          if (subscribedRef.current.has(subKey)) continue;
          subscribedRef.current.add(subKey);
          wanted.push({
            peerId: id,
            sessionId: ref.sessionId,
            trackName: ref.trackName,
            kind: key === "camera" ? "cam" : key === "screen" ? "screen" : "mic",
          });
        }
      }
      if (!wanted.length) return;
      subChainRef.current = subChainRef.current
        .then(async () => {
          const { pc, sessionId } = await ensureReceiver();
          await subscribeOn(
            sessionId,
            pc,
            wanted.map((w) => ({ sessionId: w.sessionId, trackName: w.trackName })),
            (added) => {
              for (const a of added) {
                const match = wanted.find((w) => w.trackName === a.trackName);
                if (match) midMapRef.current.set(a.mid, { peerId: match.peerId, kind: match.kind });
              }
            },
          );
        })
        .catch((err) => {
          for (const w of wanted) subscribedRef.current.delete(`${w.peerId}/${w.trackName === "camera" ? "camera" : w.trackName === "screen" ? "screen" : "mic"}/${w.sessionId}`);
          setError(err instanceof Error ? err.message : "Could not connect to the room media.");
        });
    },
    [ensureReceiver, peerId],
  );

  useEffect(() => {
    const id = setInterval(() => {
      const next: Record<string, number> = {};
      analysersRef.current.forEach(({ analyser, data }, peerId) => {
        analyser.getByteTimeDomainData(data as Uint8Array<ArrayBuffer>);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        next[peerId] = Math.sqrt(sum / data.length);
      });
      setLevels(next);
    }, 220);
    return () => clearInterval(id);
  }, []);

  /* ---------- transcript ---------- */

  const startTranscriber = useCallback(() => {
    const media = localStreamRef.current;
    const room = roomRef.current;
    const audio = media?.getAudioTracks()[0];
    if (!audio || !room) return;
    const stream = new MediaStream([audio]);
    const audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const level = new Uint8Array(analyser.fftSize);
    const rms = () => {
      analyser.getByteTimeDomainData(level);
      let sum = 0;
      for (let i = 0; i < level.length; i++) {
        const v = (level[i] - 128) / 128;
        sum += v * v;
      }
      return Math.sqrt(sum / level.length);
    };
    // Silence produces confident nonsense from any speech model, so the
    // gate is here, before the request, not after the text comes back.
    const SPEECH_RMS = 0.012;
    meterRef.current = setInterval(() => setMicLevel(rms()), 120);
    let loudest = 0;
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";

    const cycle = () => {
      if (!recorderRef.current) return;
      try {
        const rec = new MediaRecorder(stream, { mimeType: mime });
        const chunks: Blob[] = [];
        rec.ondataavailable = (e) => {
          if (e.data.size) chunks.push(e.data);
        };
        rec.onstop = async () => {
          const blob = new Blob(chunks, { type: mime });
          const heard = loudest;
          loudest = 0;
          if (blob.size > 2000 && heard > SPEECH_RMS) {
            setTranscribing(true);
            try {
              const fd = new FormData();
              fd.append("audio", blob, "chunk.webm");
              const res = await fetch("/api/transcribe", { method: "POST", body: fd });
              if (!res.ok) {
                const detail = await res.json().catch(() => ({}));
                setAiError(
                  res.status === 503
                    ? "Transcription is not configured on this deployment."
                    : `Transcription failed just now (${res.status}). Your speech is not reaching the minutes.`,
                );
                if (detail) {/* keep the response for the console */}
                throw new Error("transcribe failed");
              }
              setAiError(null);
              const data = await res.json();
              const text = String(data?.text ?? "").trim();
              const normal = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
              if (text && normal && normal !== lastLineRef.current) {
                lastLineRef.current = normal;
                room.transcript.push([
                  { id: randomId(), who: name, text, at: Date.now() },
                ]);
              }
            } catch {
              /* a lost chunk is not worth breaking the call over; the banner above says so */
            } finally {
              setTranscribing(false);
            }
          }
          if (recorderRef.current) cycle();
        };
        recorderRef.current = rec;
        rec.start();
        const tick = setInterval(() => {
          loudest = Math.max(loudest, rms());
        }, 120);
        setTimeout(() => {
          clearInterval(tick);
          if (rec.state === "recording") rec.stop();
        }, CHUNK_MS);
      } catch {
        recorderRef.current = null;
      }
    };
    recorderRef.current = { state: "inactive" } as MediaRecorder;
    cycle();
  }, [name]);

  const stopTranscriber = useCallback(() => {
    recorderRef.current = null;
    if (meterRef.current) clearInterval(meterRef.current);
    meterRef.current = null;
    setMicLevel(0);
  }, []);

  /* ---------- minutes ---------- */

  const buildMinutes = useCallback(async () => {
    const room = roomRef.current;
    if (!room) return;
    const lines = room.transcript.toArray();
    if (!lines.length) return;
    setMinutesBusy(true);
    try {
      const res = await fetch("/api/minutes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: lines.map((l) => ({ speaker: l.who, text: l.text, at: l.at })) }),
      });
      if (!res.ok) {
        setAiError("Minutes could not be written just now. The transcript is safe, try again in a moment.");
        return;
      }
      const data = await res.json();
      if (data?.minutes) {
        setMinutes(data.minutes as MinutesPayload);
        await sig.saveMinutes(code, data.minutes);
        minutesAtRef.current = lines.length;
        setAiError(null);
      }
    } catch {
      /* keep the last good set */
    } finally {
      setMinutesBusy(false);
    }
  }, [code]);

  /* ---------- lifecycle ---------- */

  useEffect(() => {
    let alive = true;
    const room = createRoomDoc();
    roomRef.current = room;

    const mirror = () => {
      setChat(room.chat.toArray());
      setTranscript(room.transcript.toArray());
    };
    room.chat.observe(mirror);
    room.transcript.observe(mirror);

    const link = attachDoc(code, peerId, room);
    docLinkRef.current = link;

    (async () => {
      try {
        setStatus("joining");
        await sig.announcePeer(code, peerId, {
          name,
          at: Date.now(),
          camOn: startCam.current,
          micOn: startMic.current,
          screenOn: false,
          tracks: {},
        });
        await startLocalMedia();
        startTranscriber();
        if (alive) setStatus("live");
      } catch (err) {
        if (!alive) return;
        setStatus("error");
        setError(
          err instanceof Error && /permission|denied/i.test(err.message)
            ? "Camera and microphone are blocked. Allow them and reload to be seen and heard."
            : "Could not join the call. " + (err instanceof Error ? err.message : ""),
        );
      }
    })();

    const stopPeers = sig.watchPeers(code, (peers) => {
      const list: Participant[] = [];
      const queue: { id: string; name: string }[] = [];
      for (const [id, node] of Object.entries(peers)) {
        // someone removed by the host, or still waiting to be let in, is not
        // in the room: they are not shown, subscribed to, or counted
        if (node.removed || node.status === "denied") continue;
        if (node.status === "pending") {
          if (id !== peerId) queue.push({ id, name: node.name ?? "Guest" });
          continue;
        }
        list.push({
          id,
          name: node.name ?? "Guest",
          camOn: Boolean(node.camOn),
          micOn: Boolean(node.micOn),
          screenOn: Boolean(node.screenOn),
          isSelf: id === peerId,
        });
      }
      list.sort((a, b) => (a.isSelf ? -1 : b.isSelf ? 1 : a.name.localeCompare(b.name)));
      queue.sort((a, b) => a.name.localeCompare(b.name));
      setParticipants(list);
      setWaiting(queue);

      const me = peers[peerId];
      if (me?.removed) setRemovedByHost(true);
      if (me?.muteNonce && me.muteNonce !== muteNonceRef.current) {
        muteNonceRef.current = me.muteNonce;
        const track = localStreamRef.current?.getAudioTracks()[0];
        if (track) track.enabled = false;
        setMicOn(false);
      }

      syncSubscriptions(peers);
      // the scribe is whoever is actually in the room, never someone still
      // waiting at the door
      const ids = list.map((p) => p.id).sort();
      link.setScribe(ids[0] === peerId);
    });

    const stopRoom = sig.watchRoom(code, (room) => {
      if (!room) return;
      setRoomClosed(Boolean(room.closed));
      setRoomMode(room.mode === "restricted" ? "restricted" : "open");
    });

    const stopMinutes = sig.watchMinutes(code, (m) => {
      if (m) setMinutes(m as MinutesPayload);
    });

    // Peers that reconnect get a new session id, and a subscription can fail
    // on a slow network. Sweeping the directory catches both.
    const sweepTimer = setInterval(() => {
      syncSubscriptions(peersRef.current);
    }, 6000);

    const minutesTimer = setInterval(() => {
      const len = room.transcript.length;
      if (len > 0 && len !== transcriptLenRef.current && len >= minutesAtRef.current + 2) {
        transcriptLenRef.current = len;
        void buildMinutes();
      }
    }, MINUTES_EVERY_MS);

    return () => {
      alive = false;
      clearInterval(minutesTimer);
      clearInterval(sweepTimer);
      stopPeers();
      stopRoom();
      stopMinutes();
      stopTranscriber();
      void sig.dropPeer(code, peerId);
      pubPcRef.current?.close();
      recvPcRef.current?.close();
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      audioElsRef.current.forEach((el) => {
        el.srcObject = null;
      });
      docLinkRef.current?.destroy();
      room.chat.unobserve(mirror);
      room.transcript.unobserve(mirror);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, peerId, name]);

  /* ---------- controls ---------- */

  // Someone who joined without a camera or a mic (blocked, or the device was
  // not there) gets one the moment they ask for it, instead of a dead button.
  const addLiveTrack = useCallback(
    async (kind: "camera" | "mic") => {
      try {
        const fresh = await navigator.mediaDevices.getUserMedia(
          kind === "camera" ? { video: true } : { audio: true },
        );
        const added = kind === "camera" ? fresh.getVideoTracks()[0] : fresh.getAudioTracks()[0];
        if (!added) return false;
        const next = new MediaStream([...(localStreamRef.current?.getTracks() ?? []), added]);
        localStreamRef.current = next;
        setLocalStream(next);
        const { pc, sessionId } = await ensurePublisher();
        pc.addTransceiver(added, { direction: "sendonly", streams: [next] });
        await publishOn(sessionId, pc, [{ track: added, trackName: kind }]);
        await pushTrackToDirectory(kind, sessionId, kind === "camera" ? "video" : "audio", true);
        return true;
      } catch {
        return false;
      }
    },
    [ensurePublisher, pushTrackToDirectory],
  );

  const toggleMic = useCallback(async () => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (!track) {
      if (await addLiveTrack("mic")) {
        setMicOn(true);
        if (!recorderRef.current) startTranscriber();
      }
      return;
    }
    const next = !track.enabled;
    track.enabled = next;
    setMicOn(next);
    await sig.patchPeer(code, peerId, { micOn: next });
  }, [addLiveTrack, code, peerId, startTranscriber]);

  const toggleCam = useCallback(async () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track) {
      if (await addLiveTrack("camera")) setCamOn(true);
      return;
    }
    const next = !track.enabled;
    track.enabled = next;
    setCamOn(next);
    await sig.patchPeer(code, peerId, { camOn: next });
  }, [addLiveTrack, code, peerId]);

  const toggleScreen = useCallback(async () => {
    if (screenOn) {
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
      setScreenOn(false);
      const sessionId = pubSessionRef.current;
      if (sessionId) await pushTrackToDirectory("screen", sessionId, "video", false);
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
      screenStreamRef.current = display;
      const track = display.getVideoTracks()[0];
      track.addEventListener("ended", () => {
        setScreenOn(false);
        const sessionId = pubSessionRef.current;
        if (sessionId) void pushTrackToDirectory("screen", sessionId, "video", false);
      });
      const { pc, sessionId } = await ensurePublisher();
      pc.addTransceiver(track, { direction: "sendonly", streams: [display] });
      await publishOn(sessionId, pc, [{ track, trackName: "screen" }]);
      await pushTrackToDirectory("screen", sessionId, "video", true);
      setScreenOn(true);
    } catch {
      setScreenOn(false);
    }
  }, [ensurePublisher, pushTrackToDirectory, screenOn]);

  // Portrait blur first: keep the person sharp, blur the room behind them.
  // If the model will not load (no wasm, no GPU, a locked-down browser) the
  // whole frame is softened instead, and the UI says which one is running.
  const toggleBlur = useCallback(async (): Promise<BlurMode> => {
    const video = localStreamRef.current?.getVideoTracks()[0];
    const pc = pubPcRef.current;
    if (!video || !pc) return "off";
    const sender = pc.getSenders().find((s) => s.track?.kind === "video");

    if (blurRef.current) {
      blurRef.current.stop();
      blurRef.current = null;
      await sender?.replaceTrack(video);
      setPreviewStream(null);
      setBlurOn(false);
      setBlurMode("off");
      return "off";
    }

    let handle;
    try {
      handle = await startPortraitBlur(video);
    } catch {
      handle = startSoftBlur(video);
    }
    await sender?.replaceTrack(handle.track);
    blurRef.current = { track: handle.track, stop: handle.stop };
    // show people what they are actually sending, not the raw camera
    setPreviewStream(new MediaStream([handle.track]));
    setBlurOn(true);
    setBlurMode(handle.mode);
    return handle.mode;
  }, []);

  const sendChat = useCallback((text: string) => {
    const room = roomRef.current;
    const body = text.trim();
    if (!room || !body) return;
    room.chat.push([{ id: randomId(), who: name, text: body, at: Date.now() }]);
  }, [name]);

  const writeMinutesNow = useCallback(async () => {
    await buildMinutes();
  }, [buildMinutes]);

  /* ---------- host actions ---------- */

  const admitPeer = useCallback(
    async (id: string) => {
      await sig.patchPeer(code, id, { status: "admitted" });
    },
    [code],
  );

  const denyPeer = useCallback(
    async (id: string) => {
      await sig.patchPeer(code, id, { status: "denied" });
    },
    [code],
  );

  const removePeer = useCallback(
    async (id: string) => {
      await sig.removePeer(code, id);
    },
    [code],
  );

  const mutePeer = useCallback(
    async (id: string) => {
      await sig.forceMute(code, id);
    },
    [code],
  );

  const closeRoom = useCallback(async () => {
    await sig.patchRoom(code, { closed: true, closedAt: Date.now() });
  }, [code]);

  const reopenRoom = useCallback(async () => {
    await sig.patchRoom(code, { closed: false });
  }, [code]);

  const changeRoomMode = useCallback(
    async (mode: sig.RoomMode) => {
      await sig.patchRoom(code, { mode });
    },
    [code],
  );

  // being removed or the room being closed ends the call here and now: the
  // camera and mic go off rather than staying on under a notice
  useEffect(() => {
    if (!removedByHost && !roomClosed) return;
    stopTranscriber();
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    void sig.dropPeer(code, peerId);
  }, [removedByHost, roomClosed, code, peerId, stopTranscriber]);

  return {
    peerId,
    status,
    error,
    participants,
    streams,
    chat,
    transcript,
    minutes,
    minutesBusy,
    transcribing,
    aiError,
    micLevel,
    levels,
    room: roomRef,
    localStream,
    micOn,
    camOn,
    screenOn,
    toggleMic,
    toggleCam,
    toggleScreen,
    toggleBlur,
    blurOn,
    blurMode,
    previewStream,
    sendChat,
    writeMinutesNow,
    stopLocalMedia,
    removedByHost,
    roomClosed,
    roomMode,
    waiting,
    admitPeer,
    denyPeer,
    removePeer,
    mutePeer,
    closeRoom,
    reopenRoom,
    changeRoomMode,
  };
}
