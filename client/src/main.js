import { io } from "socket.io-client";
import { Device } from "mediasoup-client";
import { Room, RoomEvent, Track, createLocalAudioTrack } from "livekit-client";

const isSameOriginHost =
  typeof window !== "undefined" &&
  (window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.hostname.startsWith("192.168.") ||
    window.location.hostname === "radio.gospelmentors.org" ||
    window.location.hostname === "kgcradio.onrender.com");
const SERVER_URL =
  window.__KGC_SERVER_URL ??
  (isSameOriginHost ? "" : import.meta.env.VITE_SERVER_URL || "https://radio.gospelmentors.org");
const ADMIN_SECRET = import.meta.env.VITE_ADMIN_SECRET;
if (!ADMIN_SECRET) {
  throw new Error("[KGC] VITE_ADMIN_SECRET is not set. Add it to .env.local and never hardcode it here.");
}
let socket = null;
let broadcastState = null;
let listeningState = null;
let guestSpeakerState = null;
let resumePlaybackHandler = null;

// ─── LiveKit Cloud helpers ────────────────────────────────────────────────────
let _lkConfigPromise = null;
async function getLiveKitConfig() {
  if (!_lkConfigPromise) {
    _lkConfigPromise = fetch(`${SERVER_URL}/api/livekit/config`)
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .catch(() => ({ enabled: false }));
  }
  return _lkConfigPromise;
}

async function fetchLiveKitToken(role, name, mode = "everyone") {
  const res = await fetch(`${SERVER_URL}/api/livekit/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(window.__kgcAdminToken ? { "x-admin-token": window.__kgcAdminToken } : {}),
    },
    body: JSON.stringify({
      identity: `${role}-${socket?.id || Date.now()}`,
      name: name || localStorage.getItem("kgcUserName") || "Listener",
      role,
      mode,
      adminSecret: window.__kgcAdminToken || ADMIN_SECRET,
      socketId: socket?.id,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to get LiveKit token");
  }
  return res.json();
}

// Shared mediasoup Device — created once per page load, reused everywhere.
// Avoids redundant getRouterRtpCapabilities round-trips on every broadcast/listen/guest call.
let _sharedDevice = null;
async function getOrCreateDevice() {
  if (_sharedDevice?.loaded) return _sharedDevice;
  const { rtpCapabilities } = await emitWithAck("getRouterRtpCapabilities");
  _sharedDevice = new Device();
  await _sharedDevice.load({ routerRtpCapabilities: rtpCapabilities });
  console.log("[device] Shared mediasoup device loaded");
  return _sharedDevice;
}

function initSocket() {
  socket = io(SERVER_URL, {
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    reconnectionAttempts: Infinity,
    timeout: 20000,
  });

  socket.on("connect", () => {
    console.log("[socket] Connected:", socket.id);
  });

  socket.on("disconnect", (reason) => {
    console.log("[socket] Disconnected:", reason);

    // In LiveKit mode, WebRTC audio runs independently of Socket.IO so turning off the phone screen
    // or brief cellular switches NEVER interrupt live listening or broadcasting.
    const isLiveKitListening = !!listeningState?.livekit;
    const isLiveKitBroadcasting = !!broadcastState?.livekit;

    const wasListening = !!listeningState && !isLiveKitListening;
    const wasBroadcasting = !!broadcastState && !isLiveKitBroadcasting;

    if (wasListening) {
      stopListening().catch((err) =>
        console.error("[reconnect] Error stopping listening:", err),
      );
    }
    if (wasBroadcasting) {
      stopBroadcast().catch((err) =>
        console.error("[reconnect] Error stopping broadcast:", err),
      );
    }

    window.__kgcStreamState = { wasListening, wasBroadcasting };
  });

  socket.on("reconnect", async () => {
    console.log("[socket] Reconnected:", socket.id);

    const state = window.__kgcStreamState || {};
    window.__kgcStreamState = null;

    try {
      if (state.wasListening && !listeningState) {
        console.log("[reconnect] Restarting listening session...");
        await startListening("#audioPlayer");
      }

      if (state.wasBroadcasting) {
        console.warn(
          "[reconnect] Broadcast was interrupted - please click Go Live to restart",
        );
      }
    } catch (err) {
      console.error("[reconnect] Error restoring session:", err.message);
    }
  });

  socket.on("connect_error", (error) => {
    console.error("[socket] Connection error:", error);
  });

  return socket;
}

export function emitWithAck(event, data) {
  return new Promise((resolve, reject) => {
    socket.emit(event, data, (response) => {
      if (response?.error) {
        reject(new Error(response.error));
      } else {
        resolve(response);
      }
    });
  });
}

export function getSocket() {
  return socket;
}

function showAutoplayBlocked(_audioElement) {
  let toast = document.getElementById("autoplayToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "autoplayToast";
    toast.style.cssText = `
      position: fixed;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      background: rgba(22, 12, 22, 0.96);
      border: 2px solid #F2D21B;
      border-radius: 12px;
      padding: 16px 22px;
      color: #FFFFFF;
      font-size: 14px;
      font-weight: 600;
      text-align: center;
      z-index: 9999;
      box-shadow: 0 10px 30px rgba(168, 76, 162, 0.35);
      font-family: 'DM Sans', sans-serif;
    `;
    toast.textContent = "Tap anywhere to start audio";
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }
}

// ─── Background Lock-Screen Audio Keep-Alive (Android & iOS) ──────────────────
let _keepAliveEl = null;
let _keepAliveCtx = null;

function startBackgroundKeepAlive(title = "KIM Churches Live", artist = "Live Broadcast") {
  try {
    if (!_keepAliveEl) {
      // Minimal 1-second silent PCM WAV so Android/iOS keeps WebRTC mic/playback alive when screen locks
      const sampleRate = 8000;
      const numSamples = sampleRate;
      const buf = new ArrayBuffer(44 + numSamples * 2);
      const view = new DataView(buf);
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
      writeStr(0, "RIFF");
      view.setUint32(4, 36 + numSamples * 2, true);
      writeStr(8, "WAVE");
      writeStr(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, "data");
      view.setUint32(40, numSamples * 2, true);
      const blob = new Blob([buf], { type: "audio/wav" });
      _keepAliveEl = document.createElement("audio");
      _keepAliveEl.id = "kgcKeepAliveAudio";
      _keepAliveEl.loop = true;
      _keepAliveEl.setAttribute("playsinline", "");
      _keepAliveEl.setAttribute("webkit-playsinline", "");
      _keepAliveEl.volume = 0.01;
      _keepAliveEl.style.display = "none";
      _keepAliveEl.src = URL.createObjectURL(blob);
      document.body.appendChild(_keepAliveEl);
    }
    _keepAliveEl.play().catch(() => {});
    if (!_keepAliveCtx && (window.AudioContext || window.webkitAudioContext)) {
      const AC = window.AudioContext || window.webkitAudioContext;
      _keepAliveCtx = new AC();
      const osc = _keepAliveCtx.createOscillator();
      const gain = _keepAliveCtx.createGain();
      gain.gain.value = 0.00001;
      osc.connect(gain);
      gain.connect(_keepAliveCtx.destination);
      osc.start();
    }
    _keepAliveCtx?.resume?.().catch(() => {});
    window.__updateMediaSession?.(title, artist, true);
  } catch (err) {
    console.warn("[keepalive] Warning:", err.message);
  }
}

function stopBackgroundKeepAlive() {
  if (broadcastState || guestSpeakerState) return;
  try {
    if (_keepAliveEl) {
      _keepAliveEl.pause();
    }
    if (_keepAliveCtx && _keepAliveCtx.state !== "closed") {
      _keepAliveCtx.close().catch(() => {});
      _keepAliveCtx = null;
    }
  } catch {}
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      _keepAliveCtx?.resume?.().catch(() => {});
      if (broadcastState?.livekit) {
        broadcastState.room?.startAudio?.().catch(() => {});
        broadcastState.soloRoom?.startAudio?.().catch(() => {});
      }
      if (listeningState?.livekit) {
        listeningState.room?.startAudio?.().catch(() => {});
        listeningState.audioElement?.play?.().catch(() => {});
      }
    }
  });
}

export async function setBroadcastMicMuted(muted) {
  if (!broadcastState) return false;
  try {
    if (broadcastState.livekit && broadcastState.audioTrack) {
      if (muted) await broadcastState.audioTrack.mute();
      else await broadcastState.audioTrack.unmute();
      broadcastState.micMuted = !!muted;
      return broadcastState.micMuted;
    }
    if (broadcastState.stream) {
      broadcastState.stream.getAudioTracks().forEach((t) => { t.enabled = !muted; });
      broadcastState.micMuted = !!muted;
      return broadcastState.micMuted;
    }
  } catch (err) {
    console.warn("[broadcast] Mute toggle error:", err.message);
  }
  return !!broadcastState.micMuted;
}

export function isBroadcastMicMuted() {
  return !!broadcastState?.micMuted;
}

let _preparedBroadcast = null;
export async function prepareBroadcastConnection(broadcasterName = "Pastor Stephen Kimbowa") {
  try {
    const lk = await getLiveKitConfig();
    if (!lk.enabled) return null;
    if (_preparedBroadcast && Date.now() - _preparedBroadcast.createdAt < 4 * 60 * 1000) {
      return _preparedBroadcast;
    }
    const { token, url } = await fetchLiveKitToken("broadcaster", broadcasterName);
    const room = new Room({ adaptiveStream: false, dynacast: false });
    if (typeof room.prepareConnection === "function") {
      room.prepareConnection(url, token);
    }
    _preparedBroadcast = { room, token, url, createdAt: Date.now() };
    return _preparedBroadcast;
  } catch (err) {
    console.warn("[broadcast] Pre-warm skipped:", err.message);
    return null;
  }
}

let _currentBroadcastTitle = "Live Broadcast";

export async function startBroadcast(
  title = "Live Broadcast",
  broadcasterName = "",
) {
  _currentBroadcastTitle = title || "Live Broadcast";
  try {
    const lk = await getLiveKitConfig();
    if (lk.enabled) {
      const nameToUse = broadcasterName || "Pastor Stephen Kimbowa";

      // Run availability check, microphone capture, and token fetch (if not pre-warmed) in PARALLEL
      const usePrepared =
        _preparedBroadcast &&
        _preparedBroadcast.room?.state === "disconnected" &&
        Date.now() - _preparedBroadcast.createdAt < 4 * 60 * 1000;

      const prepared = usePrepared ? _preparedBroadcast : null;
      _preparedBroadcast = null;

      const [availabilityCheck, audioTrack, tokenInfo] = await Promise.all([
        emitWithAck("checkBroadcastAvailable"),
        createLocalAudioTrack({
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }),
        prepared
          ? Promise.resolve({ token: prepared.token, url: prepared.url })
          : fetchLiveKitToken("broadcaster", nameToUse),
      ]);

      if (availabilityCheck.isLive) {
        audioTrack.stop();
        throw new Error("A broadcast is already in progress. Please wait for it to end.");
      }

      const { token, url } = tokenInfo;
      const room = prepared?.room || new Room({ adaptiveStream: false, dynacast: false });
      const adminGuestAudioEls = new Map();

      const attachAdminGuestTrack = async (targetRoom, track, participant) => {
        if (track.kind !== Track.Kind.Audio) return;
        if (participant?.identity?.startsWith("broadcaster-")) return;
        if (adminGuestAudioEls.has(track.sid)) return;
        const el = document.createElement("audio");
        el.id = `lkAdminGuest_${track.sid}`;
        el.autoplay = true;
        el.setAttribute("playsinline", "");
        el.setAttribute("webkit-playsinline", "");
        el.style.display = "none";
        document.body.appendChild(el);
        track.attach(el);
        adminGuestAudioEls.set(track.sid, { track, el });
        try {
          await targetRoom.startAudio();
          await el.play();
        } catch (err) {
          console.warn("[broadcast] Could not play guest speaker audio:", err.message);
        }
      };

      const detachAdminGuestTrack = (track) => {
        const entry = adminGuestAudioEls.get(track.sid);
        if (!entry) return;
        try { entry.track.detach(entry.el); } catch {}
        try { entry.el.remove(); } catch {}
        adminGuestAudioEls.delete(track.sid);
      };

      room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
        attachAdminGuestTrack(room, track, participant);
      });
      room.on(RoomEvent.TrackUnsubscribed, detachAdminGuestTrack);

      await room.connect(url, token);
      try { await room.startAudio(); } catch {}

      await room.localParticipant.publishTrack(audioTrack, {
        audioPreset: { maxBitrate: 32000 },
        dtx: true,
      });

      // Record mic locally in browser for R2 sermon archive
      let recorder = null;
      const chunks = [];
      const startedAt = Date.now();
      try {
        const recStream = new MediaStream([audioTrack.mediaStreamTrack]);
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : "audio/webm";
        recorder = new MediaRecorder(recStream, { mimeType, audioBitsPerSecond: 32000 });
        recorder.ondataavailable = (e) => {
          if (e.data?.size > 0) {
            chunks.push(e.data);
            if (broadcastState) broadcastState.recordedBytes = (broadcastState.recordedBytes || 0) + e.data.size;
          }
        };
        recorder.start(5000);
      } catch (recErr) {
        console.warn("[broadcast] Browser MediaRecorder unavailable:", recErr.message);
      }

      await emitWithAck("livekitStartBroadcast", {
        adminSecret: window.__kgcAdminToken || ADMIN_SECRET,
        title: _currentBroadcastTitle,
        broadcasterName: nameToUse,
      });

      broadcastState = { livekit: true, room, soloRoom: null, adminGuestAudioEls, audioTrack, recorder, chunks, startedAt, broadcasterName: nameToUse, recordedBytes: 0, micMuted: false };
      startBackgroundKeepAlive(_currentBroadcastTitle, nameToUse);

      // Connect private solo room in the background so Go Live finishes immediately!
      fetchLiveKitToken("solo-listener", nameToUse, "solo")
        .then(async ({ token: soloToken, url: soloUrl }) => {
          if (!broadcastState?.livekit) return;
          const soloRoom = new Room({ adaptiveStream: false, dynacast: false });
          soloRoom.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
            attachAdminGuestTrack(soloRoom, track, participant);
          });
          soloRoom.on(RoomEvent.TrackUnsubscribed, detachAdminGuestTrack);
          await soloRoom.connect(soloUrl, soloToken);
          if (!broadcastState?.livekit) {
            try { await soloRoom.disconnect(); } catch {}
            return;
          }
          broadcastState.soloRoom = soloRoom;
          try { await soloRoom.startAudio(); } catch {}
          soloRoom.remoteParticipants.forEach((p) => {
            p.trackPublications.forEach((pub) => {
              if (pub.track && pub.kind === Track.Kind.Audio) {
                attachAdminGuestTrack(soloRoom, pub.track, p);
              }
            });
          });
        })
        .catch((soloErr) => console.warn("[broadcast] Solo room listener failed:", soloErr.message));

      console.log("[broadcast] LiveKit broadcast started");
      return broadcastState;
    }

    console.log("[broadcast] Requesting microphone access...");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) throw new Error("No audio track obtained");

    console.log("[broadcast] Checking if broadcast is available...");
    const availabilityCheck = await emitWithAck("checkBroadcastAvailable");
    if (availabilityCheck.isLive) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(
        "A broadcast is already in progress. Please wait for it to end.",
      );
    }

    console.log("[broadcast] Getting/reusing mediasoup device...");
    const device = await getOrCreateDevice();

    console.log("[broadcast] Creating send transport...");
    const { params: sendParams } = await emitWithAck("createWebRtcTransport", {
      direction: "send",
    });
    const { id, iceParameters, iceCandidates, dtlsParameters } = sendParams;

    const transport = device.createSendTransport({
      id,
      iceParameters,
      iceCandidates,
      dtlsParameters,
    });

    console.log("[broadcast] Setting up transport connect handler...");
    transport.on("connect", async ({ dtlsParameters }, callback, errback) => {
      try {
        await emitWithAck("connectTransport", {
          direction: "send",
          dtlsParameters,
        });
        callback();
      } catch (err) {
        errback(err);
      }
    });

    console.log("[broadcast] Setting up transport produce handler...");
    transport.on(
      "produce",
      async ({ kind, rtpParameters }, callback, errback) => {
        try {
          const result = await emitWithAck("produce", {
            kind,
            rtpParameters,
            adminSecret: ADMIN_SECRET,
            title,
            broadcasterName,
          });
          callback({ id: result.producerId });
        } catch (err) {
          errback(err);
        }
      },
    );

    console.log("[broadcast] Producing audio track...");
    const producer = await transport.produce({
      track: audioTrack,
    });

    broadcastState = { device, transport, producer, stream };
    console.log("[broadcast] Broadcasting started - producer:", producer.id);
    return broadcastState;
  } catch (err) {
    console.error("[broadcast] Error:", err.message);
    throw err;
  }
}

export async function stopBroadcast() {
  if (!broadcastState) {
    console.warn("[broadcast] No active broadcast to stop");
    return;
  }

  try {
    console.log("[broadcast] Stopping broadcast...");
    if (broadcastState.livekit) {
      const { room, soloRoom, adminGuestAudioEls, audioTrack, recorder, chunks, startedAt, broadcasterName } = broadcastState;

      // Stop and upload browser recording to R2 if >= 3 seconds
      if (recorder && recorder.state !== "inactive") {
        await new Promise((resolve) => {
          recorder.onstop = resolve;
          recorder.stop();
        });
      }
      if (chunks?.length > 0 && Date.now() - startedAt >= 3000) {
        const durationSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
        const form = new FormData();
        form.append("title", _currentBroadcastTitle || "Live Broadcast");
        form.append("speaker", broadcasterName || "Pastor Stephen Kimbowa");
        form.append("duration", String(durationSeconds));
        form.append("file", blob, "sermon.webm");
        try {
          await fetch(`${SERVER_URL}/api/sermons/upload`, {
            method: "POST",
            headers: {
              ...(window.__kgcAdminToken ? { "x-admin-token": window.__kgcAdminToken } : { "x-admin-secret": ADMIN_SECRET }),
            },
            body: form,
          });
        } catch (e) {
          console.warn("[broadcast] Sermon upload failed:", e.message);
        }
      }

      adminGuestAudioEls?.forEach(({ track, el }) => {
        try { track.detach(el); } catch {}
        try { el.remove(); } catch {}
      });
      try { audioTrack?.stop(); } catch {}
      try { await soloRoom?.disconnect(); } catch {}
      try { await room?.disconnect(); } catch {}
      await emitWithAck("livekitEndBroadcast", { adminSecret: window.__kgcAdminToken || ADMIN_SECRET });
      broadcastState = null;
      stopBackgroundKeepAlive();
      window.__updateMediaSession?.("KIM Churches Radio", "Offline", false);
      console.log("[broadcast] LiveKit broadcast stopped");
      prepareBroadcastConnection(broadcasterName || "Pastor Stephen Kimbowa");
      return;
    }

    const { transport, producer, stream } = broadcastState;

    if (producer) {
      console.log("[broadcast] Closing producer...");
      try {
        producer.close();
      } catch (err) {
        console.error("[broadcast] Error closing producer:", err.message);
      }
    }

    if (transport) {
      console.log("[broadcast] Closing send transport...");
      try {
        transport.close();
      } catch (err) {
        console.error("[broadcast] Error closing transport:", err.message);
      }
    }

    if (stream) {
      console.log("[broadcast] Stopping all audio tracks...");
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (err) {
          console.error("[broadcast] Error stopping track:", err.message);
        }
      });
    }

    console.log("[broadcast] Emitting endBroadcast to server...");
    await emitWithAck("endBroadcast", {
      sermonTitle: _currentBroadcastTitle,
      adminSecret: ADMIN_SECRET,
    });

    broadcastState = null;
    console.log("[broadcast] Broadcast stopped and cleaned up");
  } catch (err) {
    console.error("[broadcast] Error during stop:", err.message);
    broadcastState = null;
    throw err;
  }
}

export function getLiveRecordingSizeBytes() {
  return broadcastState?.recordedBytes || 0;
}

export function hasListeningSession() {
  return !!listeningState;
}

export async function unlockListeningAudio() {
  if (!listeningState) return false;
  try {
    if (listeningState.livekit && listeningState.room) {
      await listeningState.room.startAudio();
    }
    if (listeningState.audioElement) {
      await listeningState.audioElement.play();
    }
    document.querySelectorAll('audio[id^="lkGuest_"]').forEach((el) => {
      el.play().catch(() => {});
    });
    listeningState.autoplayBlocked = false;
    window.__updateMediaSession?.("KIM Churches Live", "Pastor Stephen Kimbowa", true);
    return true;
  } catch (err) {
    console.warn("[listening] Unlock audio failed:", err.message);
    return false;
  }
}

export async function startListening(audioElementSelector = "#audioPlayer") {
  try {
    const lk = await getLiveKitConfig();
    if (lk.enabled) {
      const audioElement = document.querySelector(audioElementSelector);
      if (!audioElement) throw new Error(`Audio element not found: ${audioElementSelector}`);

      // Clear any previously loaded Archive sermon src before attaching live stream
      if (audioElement.getAttribute("src")) {
        audioElement.pause();
        audioElement.removeAttribute("src");
        audioElement.load();
      }

      const { token, url } = await fetchLiveKitToken("listener");
      const room = new Room();
      const attachedTracks = new Map(); // track.sid -> { track, element }
      let primaryUsed = false;

      const attachRemoteAudioTrack = async (track, participant) => {
        if (track.kind !== Track.Kind.Audio) return;
        // Never play our own speaker mic back to ourselves
        if (participant?.identity && socket?.id && participant.identity === `speaker-${socket.id}`) return;
        if (attachedTracks.has(track.sid)) return;

        let targetEl = audioElement;
        if (primaryUsed) {
          targetEl = document.createElement("audio");
          targetEl.id = `lkGuest_${track.sid}`;
          targetEl.autoplay = true;
          targetEl.setAttribute("playsinline", "");
          targetEl.setAttribute("webkit-playsinline", "");
          targetEl.style.display = "none";
          document.body.appendChild(targetEl);
        } else {
          primaryUsed = true;
        }

        track.attach(targetEl);
        attachedTracks.set(track.sid, { track, element: targetEl, isPrimary: targetEl === audioElement });

        try {
          await room.startAudio();
          await targetEl.play();
          if (listeningState) listeningState.autoplayBlocked = false;
          window.__updateMediaSession?.("KIM Churches Live", "Pastor Stephen Kimbowa", true);
          console.log("[listening] LiveKit audio playing track:", track.sid);
        } catch (err) {
          if (err.name === "NotAllowedError") {
            console.warn("[listening] Autoplay blocked — waiting for tap");
            if (listeningState) listeningState.autoplayBlocked = true;
            showAutoplayBlocked(targetEl);
            if (!resumePlaybackHandler) {
              resumePlaybackHandler = () => {
                unlockListeningAudio();
                document.removeEventListener("click", resumePlaybackHandler);
                document.removeEventListener("touchstart", resumePlaybackHandler);
                resumePlaybackHandler = null;
              };
              document.addEventListener("click", resumePlaybackHandler);
              document.addEventListener("touchstart", resumePlaybackHandler);
            }
          } else {
            console.warn("[listening] Playback warning:", err.message);
          }
        }
      };

      room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
        attachRemoteAudioTrack(track, participant);
      });

      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        const entry = attachedTracks.get(track.sid);
        if (!entry) return;
        try { track.detach(entry.element); } catch {}
        if (!entry.isPrimary) {
          try { entry.element.remove(); } catch {}
        } else {
          primaryUsed = false;
        }
        attachedTracks.delete(track.sid);
      });

      listeningState = {
        livekit: true,
        room,
        audioElement,
        attachedTracks,
        autoplayBlocked: false,
      };

      await room.connect(url, token);
      try { await room.startAudio(); } catch {}

      // Attach any already-published audio tracks
      room.remoteParticipants.forEach((p) => {
        p.trackPublications.forEach((pub) => {
          if (pub.track && pub.kind === Track.Kind.Audio) {
            attachRemoteAudioTrack(pub.track, p);
          }
        });
      });

      if (!listeningState.autoplayBlocked) {
        window.__updateMediaSession?.("KIM Churches Live", "Pastor Stephen Kimbowa", true);
      }
      console.log("[listening] LiveKit listening connected, tracks:", attachedTracks.size);
      return listeningState;
    }

    console.log("[listening] Getting/reusing mediasoup device...");
    const device = await getOrCreateDevice();

    console.log("[listening] Creating recv transport...");
    const { params: recvParams } = await emitWithAck("createWebRtcTransport", {
      direction: "recv",
    });
    const {
      id: recvId,
      iceParameters: recvIce,
      iceCandidates: recvCandidates,
      dtlsParameters: recvDtls,
    } = recvParams;

    const transport = device.createRecvTransport({
      id: recvId,
      iceParameters: recvIce,
      iceCandidates: recvCandidates,
      dtlsParameters: recvDtls,
    });

    console.log("[listening] Setting up transport connect handler...");
    transport.on("connect", async ({ dtlsParameters }, callback, errback) => {
      try {
        await emitWithAck("connectTransport", {
          direction: "recv",
          dtlsParameters,
        });
        callback();
      } catch (err) {
        errback(err);
      }
    });

    console.log("[listening] Consuming audio stream...");
    const consumerParams = await emitWithAck("consume", {
      rtpCapabilities: device.rtpCapabilities,
    });
    if (!consumerParams.id) throw new Error("No consumer created by server");

    const consumer = await transport.consume({
      id: consumerParams.id,
      producerId: consumerParams.producerId,
      kind: consumerParams.kind,
      rtpParameters: consumerParams.rtpParameters,
    });

    console.log("[listening] Attaching to audio element...");
    const audioElement = document.querySelector(audioElementSelector);
    if (!audioElement)
      throw new Error(`Audio element not found: ${audioElementSelector}`);

    const stream = new MediaStream();
    stream.addTrack(consumer.track);
    audioElement.srcObject = stream;

    try {
      await audioElement.play();
      console.log("[listening] Audio playback started");
      window.__updateMediaSession?.("KIM Churches Live", "Pastor Stephen Kimbowa", true);
    } catch (err) {
      if (err.name === "NotAllowedError") {
        console.warn(
          "[listening] Autoplay blocked, waiting for user interaction",
        );
        showAutoplayBlocked(audioElement);
        resumePlaybackHandler = () => {
          audioElement
            .play()
            .catch((e) =>
              console.error("[listening] Failed to resume:", e.message),
            );
          document.removeEventListener("click", resumePlaybackHandler);
          document.removeEventListener("touchstart", resumePlaybackHandler);
          resumePlaybackHandler = null;
        };
        document.addEventListener("click", resumePlaybackHandler);
        document.addEventListener("touchstart", resumePlaybackHandler);
      } else {
        throw err;
      }
    }

    listeningState = { device, transport, consumer, stream, audioElement };
    console.log("[listening] Listening started - consumer:", consumer.id);
    return listeningState;
  } catch (err) {
    console.error("[listening] Error:", err.message);
    throw err;
  }
}

export async function stopListening() {
  if (!listeningState) {
    console.warn("[listening] No active listening session to stop");
    return;
  }

  try {
    console.log("[listening] Stopping listening session...");

    if (resumePlaybackHandler) {
      document.removeEventListener("click", resumePlaybackHandler);
      document.removeEventListener("touchstart", resumePlaybackHandler);
      resumePlaybackHandler = null;
    }

    if (listeningState.livekit) {
      const { room, audioElement, attachedTracks } = listeningState;
      attachedTracks?.forEach(({ track, element, isPrimary }) => {
        try { track.detach(element); } catch {}
        if (!isPrimary) { try { element.remove(); } catch {} }
      });
      try { audioElement?.pause(); if (audioElement) audioElement.srcObject = null; } catch {}
      try { await room?.disconnect(); } catch {}
      listeningState = null;
      window.__updateMediaSession?.("KIM Churches Radio", "Offline", false);
      console.log("[listening] LiveKit listening stopped");
      return;
    }

    const { consumer, transport, audioElement } = listeningState;

    if (audioElement) {
      console.log("[listening] Clearing audio element...");
      try {
        audioElement.pause();
        audioElement.srcObject = null;
      } catch (err) {
        console.error("[listening] Error clearing audio:", err.message);
      }
    }

    if (consumer) {
      console.log("[listening] Closing consumer...");
      try {
        consumer.close();
      } catch (err) {
        console.error("[listening] Error closing consumer:", err.message);
      }
    }

    if (transport) {
      console.log("[listening] Closing recv transport...");
      try {
        transport.close();
      } catch (err) {
        console.error("[listening] Error closing transport:", err.message);
      }
    }

    listeningState = null;
    window.__updateMediaSession?.("KIM Churches Radio", "Offline", false);
    console.log("[listening] Listening stopped and cleaned up");
  } catch (err) {
    console.error("[listening] Error during stop:", err.message);
    listeningState = null;
    throw err;
  }
}

export async function requestToSpeak() {
  try {
    const userName = localStorage.getItem("kgcUserName") || "Anonymous";
    console.log("[speak] Requesting to speak as:", userName);
    return await emitWithAck("requestToSpeak", { name: userName });
  } catch (err) {
    console.error("[speak] Error requesting to speak:", err.message);
    throw err;
  }
}

export async function cancelSpeakRequest() {
  try {
    console.log("[speak] Cancelling speak request...");
    return await emitWithAck("cancelSpeakRequest", {});
  } catch (err) {
    console.error("[speak] Error cancelling request:", err.message);
    throw err;
  }
}

export async function startSpeaking(mode = "everyone") {
  try {
    const lk = await getLiveKitConfig();
    if (lk.enabled) {
      const { token, url } = await fetchLiveKitToken("speaker", undefined, mode);
      const room = new Room();
      await room.connect(url, token);
      const audioTrack = await createLocalAudioTrack({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      await room.localParticipant.publishTrack(audioTrack, {
        audioPreset: { maxBitrate: 32000 },
        dtx: true,
      });
      guestSpeakerState = { livekit: true, room, audioTrack, mode };
      startBackgroundKeepAlive("Speaking Live", "KIM Churches Radio");
      console.log("[speaker] LiveKit guest speaking started in mode:", mode);
      return guestSpeakerState;
    }

    console.log("[speaker] Requesting microphone access...");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) throw new Error("No audio track obtained");

    console.log("[speaker] Getting/reusing mediasoup device...");
    const device = await getOrCreateDevice();

    console.log("[speaker] Creating send transport...");
    const { params: sendParams } = await emitWithAck("createWebRtcTransport", {
      direction: "send",
    });
    const { id, iceParameters, iceCandidates, dtlsParameters } = sendParams;

    const transport = device.createSendTransport({
      id,
      iceParameters,
      iceCandidates,
      dtlsParameters,
    });

    console.log("[speaker] Setting up transport connect handler...");
    transport.on("connect", async ({ dtlsParameters }, callback, errback) => {
      try {
        await emitWithAck("connectTransport", {
          direction: "send",
          dtlsParameters,
        });
        callback();
      } catch (err) {
        errback(err);
      }
    });

    console.log("[speaker] Setting up transport produce handler...");
    transport.on(
      "produce",
      async ({ kind, rtpParameters }, callback, errback) => {
        try {
          const result = await emitWithAck("speakerProduce", {
            kind,
            rtpParameters,
          });
          callback({ id: result.producerId });
        } catch (err) {
          errback(err);
        }
      },
    );

    console.log("[speaker] Producing audio track...");
    const producer = await transport.produce({
      track: audioTrack,
    });

    guestSpeakerState = { device, transport, producer, stream };
    console.log("[speaker] Guest speaking started - producer:", producer.id);
    return guestSpeakerState;
  } catch (err) {
    console.error("[speaker] Error:", err.message);
    throw err;
  }
}

export async function stopSpeaking() {
  if (!guestSpeakerState) {
    console.warn("[speaker] No active speaking session to stop");
    return;
  }

  try {
    console.log("[speaker] Stopping speaking session...");
    if (guestSpeakerState.livekit) {
      const { room, audioTrack } = guestSpeakerState;
      try { audioTrack?.stop(); } catch {}
      try { await room?.disconnect(); } catch {}
      guestSpeakerState = null;
      stopBackgroundKeepAlive();
      console.log("[speaker] LiveKit speaking stopped");
      return;
    }

    const { transport, producer, stream } = guestSpeakerState;

    if (producer) {
      console.log("[speaker] Closing producer...");
      try {
        producer.close();
      } catch (err) {
        console.error("[speaker] Error closing producer:", err.message);
      }
    }

    if (transport) {
      console.log("[speaker] Closing send transport...");
      try {
        transport.close();
      } catch (err) {
        console.error("[speaker] Error closing transport:", err.message);
      }
    }

    if (stream) {
      console.log("[speaker] Stopping all audio tracks...");
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (err) {
          console.error("[speaker] Error stopping track:", err.message);
        }
      });
    }

    guestSpeakerState = null;
    console.log("[speaker] Speaking stopped and cleaned up");
  } catch (err) {
    console.error("[speaker] Error during stop:", err.message);
    guestSpeakerState = null;
    throw err;
  }
}

// Track active guest speaker consumers so we can clean them up
const guestConsumers = new Map(); // producerId â†’ { transport, consumer, audioElement }

// Called when a guest speaker is approved and starts producing
// Creates a new recv transport + consumer for their producerId
export async function consumeGuestSpeaker(producerId, speakerName) {
  try {
    console.log("[guest] Consuming guest speaker:", speakerName, producerId);

    // Step 1: get/reuse shared mediasoup device
    const device = await getOrCreateDevice();

    // Step 2: ask server to create a recv transport AND consumer in one shot
    const guestResponse = await emitWithAck("consumeGuest", {
      producerId,
      rtpCapabilities: device.rtpCapabilities,
    });

    if (guestResponse.error) {
      throw new Error("consumeGuest server error: " + guestResponse.error);
    }
    if (!guestResponse.transportParams) {
      throw new Error("consumeGuest failed: no transport — got: " + JSON.stringify(guestResponse));
    }
    if (!guestResponse.consumerId && !guestResponse.id) {
      throw new Error("consumeGuest failed: no consumer — got: " + JSON.stringify(guestResponse));
    }

    const { transportParams } = guestResponse;
    const consumerParams = {
      id: guestResponse.id || guestResponse.consumerId,
      producerId: guestResponse.producerId,
      kind: guestResponse.kind,
      rtpParameters: guestResponse.rtpParameters,
    };

    // Step 3: create local recv transport
    const guestTransport = device.createRecvTransport({
      id: transportParams.id,
      iceParameters: transportParams.iceParameters,
      iceCandidates: transportParams.iceCandidates,
      dtlsParameters: transportParams.dtlsParameters,
    });

    // Step 4: wire connect handler (fires when transport.consume() is called below)
    guestTransport.on("connect", async ({ dtlsParameters }, callback, errback) => {
      try {
        await emitWithAck("connectTransportById", {
          transportId: transportParams.id,
          dtlsParameters,
        });
        callback();
      } catch (err) {
        errback(err);
      }
    });

    // Step 5: consume — this triggers the connect handler above
    const consumer = await guestTransport.consume({
      id: consumerParams.id,
      producerId: consumerParams.producerId,
      kind: consumerParams.kind,
      rtpParameters: consumerParams.rtpParameters,
    });



    // Step 6: wire up audio element
    let audioEl = document.getElementById(`guestAudio_${producerId}`);
    if (!audioEl) {
      audioEl = document.createElement("audio");
      audioEl.id = `guestAudio_${producerId}`;
      audioEl.autoplay = true;
      audioEl.style.display = "none";
      document.body.appendChild(audioEl);
    }
    const stream = new MediaStream();
    stream.addTrack(consumer.track);
    audioEl.srcObject = stream;
    try {
      await audioEl.play();
      console.log("[guest] Guest speaker audio playing:", speakerName);
    } catch (err) {
      if (err.name === "NotAllowedError") showAutoplayBlocked(audioEl);
    }

    guestConsumers.set(producerId, { transport: guestTransport, consumer, audioElement: audioEl });
    console.log("[guest] Guest consumer ready:", speakerName, producerId);
    return { transport: guestTransport, consumer };
  } catch (err) {
    console.error("[guest] Error consuming guest speaker:", err.message);
    throw err;
  }
}
export function stopGuestConsumer(producerId) {
  const gc = guestConsumers.get(producerId);
  if (!gc) return;
  try {
    gc.consumer.close();
  } catch {}
  try {
    gc.transport.close();
  } catch {}
  try {
    gc.audioElement.pause();
    gc.audioElement.remove();
  } catch {}
  guestConsumers.delete(producerId);
  console.log("[guest] Guest consumer stopped:", producerId);
}

initSocket();
getLiveKitConfig();

export function setupChatListeners(messageCallback, extraCallbacks = {}) {
  const { onChatPause, onChatError, onChatBannedList } = extraCallbacks;

  socket.on("newMessage", (msg) => {
    console.log("[chat] New message:", msg.name, msg.text);
    messageCallback(msg);
  });

  socket.on("recentMessages", (messages) => {
    console.log("[chat] Recent messages:", messages.length);
    messages.forEach((msg) => messageCallback(msg));
  });

  socket.on("userJoined", ({ name }) => {
    console.log("[chat] User joined:", name);
  });

  socket.on("messageDeleted", ({ msgId }) => {
    console.log("[chat] Message deleted:", msgId);
    document.querySelectorAll(`[data-msg-id="${msgId}"]`).forEach((el) => el.remove());
    // Update message count
    const feed = document.getElementById("msgFeed");
    const msgCount = feed?.querySelectorAll(".msg").length || 0;
    const msgCountEl = document.getElementById("msgCount");
    const msgCountStatEl = document.getElementById("msgCountStat");
    if (msgCountEl) msgCountEl.textContent = msgCount;
    if (msgCountStatEl) msgCountStatEl.textContent = msgCount;
  });

  socket.on("chatPauseStatus", (status) => {
    onChatPause?.(status);
  });

  socket.on("chatError", ({ error }) => {
    onChatError?.(error);
  });

  socket.on("chatBannedList", (list) => {
    onChatBannedList?.(list);
  });
}

export function setupListenerUpdates(countCallback) {
  socket.on("listenersUpdate", ({ count, listeners }) => {
    console.log("[listeners] Update:", count, "listening");
    countCallback(count, listeners);
  });
}

export function setupBroadcastListeners(callbacks = {}) {
  const {
    onBroadcastStart,
    onBroadcastEnd,
    onSpeakApproved,
    onSpeakRejected,
    onRemovedFromStage,
    onGuestSpeakerStarted,
  } = callbacks;

  socket.on("broadcasterStarted", ({ producerId, title, broadcasterName }) => {
    console.log("[broadcast] Broadcaster started with producer:", producerId);
    onBroadcastStart?.({ producerId, title, broadcasterName });
  });

  socket.on("broadcastEnded", ({ sessionId, reason }) => {
    console.log("[broadcast] Broadcast ended:", reason || "unknown");
    onBroadcastEnd?.({ sessionId, reason });
  });

  socket.on("speakRequestApproved", ({ mode }) => {
    console.log("[speak] Speak request approved with mode:", mode);
    onSpeakApproved?.({ mode });
  });

  socket.on("speakRequestRejected", () => {
    console.log("[speak] Speak request rejected");
    onSpeakRejected?.();
  });

  socket.on("removedFromStage", async () => {
    console.log("[speak] Removed from stage");
    await stopSpeaking();
    onRemovedFromStage?.();
  });

  socket.on("speakerMuted", async () => {
    console.log("[speaker] Speaker muted by admin");
    if (guestSpeakerState?.audioTrack) {
      try { await guestSpeakerState.audioTrack.mute(); } catch {}
    }
    if (guestSpeakerState?.producer) {
      try {
        guestSpeakerState.producer.pause();
      } catch {}
    }
    callbacks.onMuted?.();
  });

  socket.on("speakerUnmuted", async () => {
    console.log("[speaker] Speaker unmuted by admin");
    if (guestSpeakerState?.audioTrack) {
      try { await guestSpeakerState.audioTrack.unmute(); } catch {}
    }
    if (guestSpeakerState?.producer) {
      try {
        guestSpeakerState.producer.resume();
      } catch {}
    }
    callbacks.onUnmuted?.();
  });

  socket.on("guestSpeakerStarted", ({ producerId, speakerName }) => {
    console.log(
      "[broadcast] Guest speaker started:",
      speakerName,
      "producer:",
      producerId,
    );
    onGuestSpeakerStarted?.({ producerId, speakerName });
  });

  socket.on("banned", () => {
    console.warn("[broadcast] You have been banned from this broadcast");
    alert("You have been removed from the broadcast.");
    window.location.reload();
  });
}

console.log("[main] KIM Churches Radio client initialized");








window.getSocket = getSocket;
window.__getListeningState = () => listeningState;
window.__getBroadcastState = () => broadcastState;
window.__getGuestSpeakerState = () => guestSpeakerState;
window.__getBroadcastAudioTrack = () => {
  if (broadcastState?.livekit) return broadcastState.audioTrack?.mediaStreamTrack || null;
  return broadcastState?.stream?.getAudioTracks?.()[0] || null;
};