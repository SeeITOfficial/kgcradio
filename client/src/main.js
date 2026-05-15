import { io } from "socket.io-client";
import { Device } from "mediasoup-client";

const SERVER_URL =
  window.__KGC_SERVER_URL ||
  import.meta.env.VITE_SERVER_URL ||
  "https://159.69.208.189";
const ADMIN_SECRET = import.meta.env.VITE_ADMIN_SECRET || "churchradio2026"

let socket = null;
let broadcastState = null;
let listeningState = null;
let guestSpeakerState = null;
let resumePlaybackHandler = null;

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

    const wasListening = !!listeningState;
    const wasBroadcasting = !!broadcastState;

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
      background: rgba(13, 11, 7, 0.95);
      border: 1px solid rgba(201, 168, 76, 0.3);
      border-radius: 8px;
      padding: 16px 20px;
      color: #F5F0E8;
      font-size: 14px;
      font-weight: 500;
      text-align: center;
      z-index: 9999;
      font-family: 'DM Sans', sans-serif;
    `;
    toast.textContent = "Tap anywhere to start audio";
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }
}

export async function startBroadcast(
  title = "Live Broadcast",
  broadcasterName = "",
) {
  try {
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

    console.log("[broadcast] Getting router RTP capabilities...");
    const { rtpCapabilities } = await emitWithAck("getRouterRtpCapabilities");

    console.log("[broadcast] Creating mediasoup Device...");
    const device = new Device();
    await device.load({ routerRtpCapabilities: rtpCapabilities });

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
      adminSecret: ADMIN_SECRET,
      sermonTitle: "Live Broadcast",
    });

    broadcastState = null;
    console.log("[broadcast] Broadcast stopped and cleaned up");
  } catch (err) {
    console.error("[broadcast] Error during stop:", err.message);
    broadcastState = null;
    throw err;
  }
}

export async function startListening(audioElementSelector = "#audioPlayer") {
  try {
    console.log("[listening] Getting router RTP capabilities...");
    const { rtpCapabilities } = await emitWithAck("getRouterRtpCapabilities");

    console.log("[listening] Creating mediasoup Device...");
    const device = new Device();
    await device.load({ routerRtpCapabilities: rtpCapabilities });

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

export async function startSpeaking() {
  try {
    console.log("[speaker] Requesting microphone access...");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const audioTrack = stream.getAudioTracks()[0];
    if (!audioTrack) throw new Error("No audio track obtained");

    console.log("[speaker] Getting router RTP capabilities...");
    const { rtpCapabilities } = await emitWithAck("getRouterRtpCapabilities");

    console.log("[speaker] Creating mediasoup Device...");
    const device = new Device();
    await device.load({ routerRtpCapabilities: rtpCapabilities });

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
const guestConsumers = new Map(); // producerId → { transport, consumer, audioElement }

// Called when a guest speaker is approved and starts producing
// Creates a new recv transport + consumer for their producerId
export async function consumeGuestSpeaker(producerId, speakerName) {
  try {
    console.log("[guest] Consuming guest speaker:", speakerName, producerId);

    const { rtpCapabilities: routerCaps } = await emitWithAck(
      "getRouterRtpCapabilities",
    );
    const device = new Device();
    await device.load({ routerRtpCapabilities: routerCaps });

    // Need a fresh recv transport — existing one is already consuming main broadcast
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

    // Use consumeGuest event — server creates a new transport + consumer
    const guestResponse = await emitWithAck("consumeGuest", {
      producerId,
      rtpCapabilities: device.rtpCapabilities,
    });
    if (!guestResponse.id)
      throw new Error(
        "No guest consumer created: " + (guestResponse.error || ""),
      );

    // Server returns both consumer params AND transport params for the new transport
    const { transportParams } = guestResponse;

    // We need to connect the new transport the server created
    // Create a client-side recv transport using the server's transport params
    const guestTransport = device.createRecvTransport({
      id: transportParams.id,
      iceParameters: transportParams.iceParameters,
      iceCandidates: transportParams.iceCandidates,
      dtlsParameters: transportParams.dtlsParameters,
    });

    guestTransport.on(
      "connect",
      async ({ dtlsParameters }, callback, errback) => {
        try {
          // Tell server to connect this specific transport by ID
          await emitWithAck("connectTransportById", {
            transportId: transportParams.id,
            dtlsParameters,
          });
          callback();
        } catch (err) {
          errback(err);
        }
      },
    );

    const consumer = await guestTransport.consume({
      id: guestResponse.id,
      producerId: guestResponse.producerId,
      kind: guestResponse.kind,
      rtpParameters: guestResponse.rtpParameters,
    });

    // Create a dedicated audio element for this guest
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
      console.log("[guest] Guest audio playing:", speakerName);
    } catch (err) {
      if (err.name === "NotAllowedError") {
        showAutoplayBlocked(audioEl);
      }
    }

    guestConsumers.set(producerId, {
      transport: guestTransport,
      consumer,
      audioElement: audioEl,
    });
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

export function setupChatListeners(messageCallback) {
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
    const el = document.querySelector(`[data-msg-id="${msgId}"]`);
    if (el) el.remove();
    // Update message count
    const feed = document.getElementById("msgFeed");
    const msgCount = feed?.querySelectorAll(".msg").length || 0;
    const msgCountEl = document.getElementById("msgCount");
    const msgCountStatEl = document.getElementById("msgCountStat");
    if (msgCountEl) msgCountEl.textContent = msgCount;
    if (msgCountStatEl) msgCountStatEl.textContent = msgCount;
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

  socket.on("speakerMuted", () => {
    console.log("[speaker] Speaker muted by admin");
    if (guestSpeakerState?.producer) {
      try {
        guestSpeakerState.producer.pause();
      } catch {}
    }
    callbacks.onMuted?.();
  });

  socket.on("speakerUnmuted", () => {
    console.log("[speaker] Speaker unmuted by admin");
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
