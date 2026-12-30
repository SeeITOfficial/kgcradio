// src/services/socketHandler.js
// Handles all Socket.IO events for WebRTC signaling + live chat
//
// WebRTC connection flow (simplified):
// 1. Client requests RTP capabilities from server
// 2. Client creates a transport (ICE/DTLS handshake)
// 3. Broadcaster creates a "producer" (sends audio)
// 4. Each listener creates a "consumer" (receives audio from that producer)
// 5. All negotiation happens via these socket events, not HTTP

const mediasoupManager = require("./mediasoupManager");
const broadcastState = require("./broadcastState");
const analytics = require("./analytics");
const { sendNotificationToAdmins } = require("./pushNotifications");
const { isAdmin } = require("./adminAuth");
const { listSermons } = require("./storage");
const { startRecording, stopRecording } = require("./recorder");
const mediasoupConfig = require("../config/mediasoup");

const { RoomServiceClient } = require("livekit-server-sdk");

let _broadcasterGraceTimer = null;
let _cachedCatalogSermons = [];
let _catalogFetchedAt = 0;
let _analyticsPushTimer = null;

async function getCatalogSermons() {
  if (Date.now() - _catalogFetchedAt < 60000 && _cachedCatalogSermons.length > 0) {
    return _cachedCatalogSermons;
  }
  try {
    const res = await listSermons({ limit: 100 });
    _cachedCatalogSermons = res?.sermons || [];
    _catalogFetchedAt = Date.now();
  } catch {}
  return _cachedCatalogSermons;
}

async function emitAdminAnalytics(io, targetSocket = null) {
  const hostSockets = targetSocket
    ? [targetSocket]
    : Array.from(io.sockets.sockets.values()).filter((s) => s.data?.isHost);
  if (hostSockets.length === 0) return;

  const onlineListeners = broadcastState.getListeners().filter((l) => !l.isHost);
  const sermonsList = await getCatalogSermons();
  const snapshot = analytics.getSnapshot({
    sermonsList,
    onlineListeners,
    isLive: broadcastState.state.isLive,
  });
  hostSockets.forEach((s) => s.emit("adminAnalyticsUpdate", snapshot));
}

function scheduleAdminAnalyticsPush(io, delayMs = 600) {
  clearTimeout(_analyticsPushTimer);
  _analyticsPushTimer = setTimeout(() => {
    emitAdminAnalytics(io).catch(() => {});
  }, delayMs);
}

async function isLiveKitBroadcasterStillActive() {
  try {
    const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
    if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) return false;
    const svc = new RoomServiceClient(
      LIVEKIT_URL.replace("wss://", "https://"),
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
    );
    const participants = await svc.listParticipants("kgc-live");
    return participants.some((p) => p.identity?.startsWith("broadcaster-") && p.tracks?.length > 0);
  } catch {
    return false;
  }
}

module.exports = function setupSocket(io) {
  analytics.setChangeListener(() => scheduleAdminAnalyticsPush(io, 500));

  io.on("connection", (socket) => {
    console.log(`[socket] Connected: ${socket.id}`);

    // ─── STEP 1: Client requests server RTP capabilities ─────────────────────
    // Server tells client what codecs it supports
    // Client uses this to set up its own encoder to match
    socket.on("getRouterRtpCapabilities", async (_, callback) => {
      try {
        const rtpCapabilities = await mediasoupManager.getRtpCapabilities();
        callback({ rtpCapabilities });
      } catch (err) {
        callback({ error: err.message });
      }
    });

    // ─── STEP 2: Create WebRTC transport ─────────────────────────────────────
    // Creates the ICE/DTLS tunnel between client and server
    // direction: 'send' (broadcaster) or 'recv' (listener)
    socket.on("createWebRtcTransport", async ({ direction }, callback) => {
      try {
        const { transport, params } =
          await mediasoupManager.createWebRtcTransport();

        // Store transport keyed by socket + direction
        const existing = broadcastState.state.transports.get(socket.id) || {};
        broadcastState.state.transports.set(socket.id, {
          ...existing,
          [direction]: transport,
        });

        callback({ params });
      } catch (err) {
        callback({ error: err.message });
      }
    });

    // ─── STEP 3a: Connect transport (DTLS handshake) ─────────────────────────
    socket.on(
      "connectTransport",
      async ({ direction, dtlsParameters }, callback) => {
        try {
          const transports = broadcastState.state.transports.get(socket.id);
          if (!transports?.[direction]) throw new Error("Transport not found");

          await transports[direction].connect({ dtlsParameters });
          callback({ success: true });
        } catch (err) {
          callback({ error: err.message });
        }
      },
    );

    // ─── STEP 3b: Broadcaster produces audio ─────────────────────────────────
    // After transport is connected, broadcaster starts sending audio
    socket.on(
      "produce",
      async (
        { kind, rtpParameters, adminSecret, title, broadcasterName },
        callback,
      ) => {
        console.log("[socket] Produce event received", {
          kind,
          title,
          broadcasterName,
        });
        try {
          // Validate admin credentials
          if (!isAdmin(adminSecret)) {
            return callback({ error: "Unauthorized" });
          }

          const transports = broadcastState.state.transports.get(socket.id);
          if (!transports?.send) throw new Error("Send transport not found");

          const producer = await transports.send.produce({
            kind,
            rtpParameters,
            ...mediasoupConfig.producerOptions,
          });

          // Store producer in broadcast state
          broadcastState.state.producer = producer;
          broadcastState.state.broadcastTitle = title || "Live Broadcast";
          broadcastState.state.broadcasterName = broadcasterName || "Pastor";
          broadcastState.startBroadcast(socket.id);

          // Start recording
          try {
            await startRecording(producer);
          } catch (recErr) {
            console.error(
              "[socket] Recording failed to start:",
              recErr.message,
            );
            // Don't block the broadcast if recording fails
          }

          // Notify all connected listeners that broadcast started
          socket.broadcast.emit("broadcasterStarted", {
            producerId: producer.id,
            title: broadcastState.state.broadcastTitle || "Live Broadcast",
            broadcasterName:
              broadcastState.state.listeners.get(socket.id)?.name ||
              "Pastor Stephen Kimbowa",
          });

          // Tell broadcaster the UI-visible status
          io.emit("broadcastStatus", broadcastState.getStatus());

          producer.on("transportclose", () => {
            console.log("[socket] Producer transport closed");
          });

          callback({ producerId: producer.id });
        } catch (err) {
          callback({ error: err.message });
        }
      },
    );

    // ─── STEP 3c: Listener consumes audio ────────────────────────────────────
    // Listener sets up their receive transport to pull from the broadcaster's producer
    socket.on("consume", async ({ rtpCapabilities }, callback) => {
      try {
        const { producer } = broadcastState.state;
        if (!producer) return callback({ error: "No active broadcast" });

        // Check if this listener's device can handle our codec
        const canConsume = await mediasoupManager.canConsume({
          producerId: producer.id,
          rtpCapabilities,
        });
        if (!canConsume)
          return callback({ error: "Cannot consume — incompatible codec" });

        const transports = broadcastState.state.transports.get(socket.id);
        if (!transports?.recv) throw new Error("Recv transport not found");

        const consumer = await transports.recv.consume({
          producerId: producer.id,
          rtpCapabilities,
          paused: false,
        });

        // Store consumer for cleanup later
        broadcastState.state.consumers.set(socket.id, consumer);

        consumer.on("transportclose", () => {
          broadcastState.state.consumers.delete(socket.id);
        });

        callback({
          id: consumer.id,
          producerId: producer.id,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters,
        });
      } catch (err) {
        callback({ error: err.message });
      }
    });

    // ─── Listener joins with name ─────────────────────────────────────────────
    socket.on("joinLive", ({ name, clientId, adminSecret }) => {
      const socketIp = socket.handshake.headers["x-forwarded-for"]?.split(",")[0]?.trim() || socket.handshake.address;
      // Check if user is banned
      if (broadcastState.isBanned(socketIp) || broadcastState.isBanned(socket.id)) {
        socket.emit("banned");
        return;
      }

      const safeName = (name || "Anonymous").trim().slice(0, 40);
      const isHostUser = isAdmin(adminSecret);
      socket.data.clientId = clientId || socket.id;
      socket.data.ip = socketIp;
      socket.data.name = safeName;
      socket.data.isHost = isHostUser;
      broadcastState.addListener(socket.id, safeName, socket.data.clientId, isHostUser);

      // If Admin reconnected after lock screen while LiveKit broadcast is live, restore broadcaster socket ownership
      if (isHostUser && broadcastState.state.isLive && broadcastState.state.livekitMode) {
        clearTimeout(_broadcasterGraceTimer);
        _broadcasterGraceTimer = null;
        broadcastState.state.broadcaster = socket.id;
      }

      // Notify everyone (including admin) of updated listener list
      io.emit("listenersUpdate", {
        count: broadcastState.getListeners().length,
        listeners: broadcastState.getListeners(),
      });

      const nonHostListeners = broadcastState.getListeners().filter((l) => !l.isHost);
      analytics.recordListenerJoin({
        clientId: socket.data.clientId,
        isHost: isHostUser,
        onlineNonHostCount: nonHostListeners.length,
      });

      const audienceAlert = analytics.evaluateAudienceMilestone({
        onlineListeners: nonHostListeners,
        isLive: broadcastState.state.isLive,
      });
      if (audienceAlert) {
        Array.from(io.sockets.sockets.values())
          .filter((s) => s.data?.isHost)
          .forEach((s) => s.emit("adminAudienceAlert", audienceAlert));
        sendNotificationToAdmins({
          title: `${audienceAlert.count} Listeners Online — Go Live!`,
          body: audienceAlert.message,
          url: process.env.FRONTEND_URL || "https://radio.gospelmentors.org",
          milestone: audienceAlert.milestone,
          count: audienceAlert.count,
        }).catch(console.error);
      }

      if (isHostUser) {
        emitAdminAnalytics(io, socket).catch(() => {});
      } else {
        scheduleAdminAnalyticsPush(io, 300);
      }

      // Tell the joining listener about any active broadcast
      const { isLive } = broadcastState.getStatus();
      if (isLive && (broadcastState.state.producer || broadcastState.state.livekitMode)) {
        socket.emit("broadcasterStarted", {
          producerId: broadcastState.state.producer?.id || "livekit",
          title: broadcastState.state.broadcastTitle || "Live Broadcast",
          broadcasterName:
            broadcastState.state.listeners.get(broadcastState.state.broadcaster)
              ?.name || broadcastState.state.broadcasterName || "Pastor Stephen Kimbowa",
        });
      }

      // Send persisted chat history + pause status (and moderation list for admin)
      socket.emit("recentMessages", broadcastState.state.messages.slice(-500));
      socket.emit("chatPauseStatus", broadcastState.getChatPauseStatus());
      if (isHostUser) {
        socket.emit("chatBannedList", broadcastState.getChatBannedList());
      }

      // Announce join to the room
      socket.broadcast.emit("userJoined", { name: safeName });

      console.log(
        `[socket] ${safeName} joined — ${broadcastState.state.listeners.size} listening`,
      );
    });

    // ─── Chat message (works both during live broadcasts and when offline) ─────
    socket.on("sendMessage", ({ text, name, clientId, adminSecret }) => {
      const socketIp =
        socket.data.ip ||
        socket.handshake.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
        socket.handshake.address;
      if (broadcastState.isBanned(socketIp) || broadcastState.isBanned(socket.id)) {
        socket.emit("chatError", { error: "You have been banned" });
        return;
      }

      let listener = broadcastState.state.listeners.get(socket.id);
      const isBroadcaster = socket.id === broadcastState.state.broadcaster;
      const isSenderHost = isBroadcaster || !!listener?.isHost || isAdmin(adminSecret) || !!socket.data.isHost;
      const senderClientId = clientId || listener?.clientId || socket.data.clientId || socket.id;

      // Recover seamlessly if a listener sends after reconnect/server wake before joinLive finished
      if (!listener && !isSenderHost) {
        const fallbackName = (name || socket.data.name || "").trim().slice(0, 40);
        if (!fallbackName) {
          socket.emit("chatError", { error: "Please enter your name to send messages" });
          return;
        }
        socket.data.clientId = senderClientId;
        socket.data.ip = socketIp;
        socket.data.name = fallbackName;
        socket.data.isHost = false;
        broadcastState.addListener(socket.id, fallbackName, senderClientId, false);
        listener = broadcastState.state.listeners.get(socket.id);
        io.emit("listenersUpdate", {
          count: broadcastState.getListeners().length,
          listeners: broadcastState.getListeners(),
        });
      }

      const senderName = listener
        ? listener.name
        : (name || socket.data.name || broadcastState.state.broadcasterName || "Pastor Stephen Kimbowa")
            .trim()
            .slice(0, 40);

      if (!isSenderHost) {
        const pauseState = broadcastState.getChatPauseStatus();
        if (pauseState.paused) {
          socket.emit("chatError", { error: "Chat is currently paused by the host" });
          return;
        }
        if (broadcastState.isChatBanned(senderClientId, socketIp)) {
          socket.emit("chatError", { error: "You have been banned from sending messages" });
          return;
        }
      }

      // Sanitise: trim whitespace, strip HTML tags
      const clean = (text || "")
        .trim()
        .replace(/<[^>]*>/g, "")
        .slice(0, 300);
      if (!clean) return;

      const msg = broadcastState.addMessage({
        socketId: socket.id,
        clientId: senderClientId,
        name: senderName,
        text: clean,
        isHost: isSenderHost,
      });

      // Broadcast to everyone including sender (consistent UI)
      io.emit("newMessage", msg);
    });

    // ─── Delete a message (individual's own message OR admin) ─────────────────
    socket.on("deleteMessage", ({ msgId, clientId, adminSecret }, callback) => {
      const msg = broadcastState.getMessageById(msgId);
      if (!msg) return callback?.({ error: "Message not found" });

      const requesterClientId = clientId || socket.data.clientId;
      const canDelete =
        isAdmin(adminSecret) ||
        msg.socketId === socket.id ||
        (requesterClientId && msg.clientId && msg.clientId === requesterClientId);

      if (!canDelete) return callback?.({ error: "Unauthorized" });

      broadcastState.deleteMessage(msgId);
      io.emit("messageDeleted", { msgId });
      callback?.({ success: true });
    });

    // ─── Admin: ban/unban an individual from sending chat messages ────────────
    socket.on("adminBanFromChat", ({ targetClientId, targetSocketId, name, adminSecret }, callback) => {
      if (!isAdmin(adminSecret)) return callback?.({ error: "Unauthorized" });
      const targetSocket = targetSocketId ? io.sockets.sockets.get(targetSocketId) : null;
      const targetIp = targetSocket?.data?.ip || targetSocket?.handshake?.address || null;
      const entry = broadcastState.banFromChat({
        clientId: targetClientId || targetSocket?.data?.clientId || targetSocketId,
        name: name || targetSocket?.data?.name || "Listener",
        ip: targetIp,
      });
      if (targetSocket) {
        targetSocket.emit("chatError", { error: "You have been banned from sending messages" });
      }
      io.emit("chatBannedList", broadcastState.getChatBannedList());
      callback?.({ success: true, entry });
    });

    socket.on("adminUnbanFromChat", ({ clientId, adminSecret }, callback) => {
      if (!isAdmin(adminSecret)) return callback?.({ error: "Unauthorized" });
      broadcastState.unbanFromChat(clientId);
      io.emit("chatBannedList", broadcastState.getChatBannedList());
      callback?.({ success: true });
    });

    // ─── Admin: pause/resume chat messaging ───────────────────────────────────
    socket.on("adminSetChatPause", ({ paused, mode, durationMinutes, adminSecret }, callback) => {
      if (!isAdmin(adminSecret)) return callback?.({ error: "Unauthorized" });
      const status = broadcastState.setChatPause(
        { paused: !!paused, mode: mode || null, durationMinutes: Number(durationMinutes) || 0 },
        (resumedStatus) => {
          io.emit("chatPauseStatus", resumedStatus);
        },
      );
      io.emit("chatPauseStatus", status);
      callback?.({ success: true, status });
    });

    // ─── Admin: end broadcast ─────────────────────────────────────────────────
    socket.on(
      "endBroadcast",
      async ({ adminSecret, sermonTitle }, callback) => {
        if (!isAdmin(adminSecret)) {
          return callback?.({ error: "Unauthorized" });
        }

        try {
          // Stop recording + trigger upload
          const recordingResult = await stopRecording(sermonTitle);
          // End mediasoup session
          const session = broadcastState.endBroadcast();

          // Notify all listeners broadcast has ended
          io.emit("broadcastEnded", { sessionId: session.sessionId });
          io.emit("broadcastStatus", broadcastState.getStatus());
          io.emit("chatPauseStatus", broadcastState.getChatPauseStatus());

          callback?.({ success: true, recording: recordingResult, session });
        } catch (err) {
          callback?.({ error: err.message });
        }
      },
    );

    // ─── LiveKit Cloud: broadcast lifecycle events ───────────────────────────
    socket.on(
      "livekitStartBroadcast",
      ({ adminSecret, title, broadcasterName }, callback) => {
        if (!isAdmin(adminSecret)) {
          return callback?.({ error: "Unauthorized" });
        }
        broadcastState.state.livekitMode = true;
        broadcastState.state.broadcastTitle = title || "Live Broadcast";
        broadcastState.state.broadcasterName = broadcasterName || "Pastor Stephen Kimbowa";
        broadcastState.startBroadcast(socket.id);

        socket.broadcast.emit("broadcasterStarted", {
          producerId: "livekit",
          title: broadcastState.state.broadcastTitle,
          broadcasterName: broadcastState.state.broadcasterName,
        });
        io.emit("broadcastStatus", broadcastState.getStatus());
        callback?.({ success: true });
      },
    );

    socket.on(
      "livekitEndBroadcast",
      ({ adminSecret }, callback) => {
        if (!isAdmin(adminSecret)) {
          return callback?.({ error: "Unauthorized" });
        }
        broadcastState.state.livekitMode = false;
        const session = broadcastState.endBroadcast();
        io.emit("broadcastEnded", { sessionId: session.sessionId });
        io.emit("broadcastStatus", broadcastState.getStatus());
        io.emit("chatPauseStatus", broadcastState.getChatPauseStatus());
        callback?.({ success: true, session });
      },
    );

    // ─── Guest speaker: request to speak ──────────────────────────────────────
    socket.on("requestToSpeak", ({ name }, callback) => {
      try {
        if (!broadcastState.state.isLive || !broadcastState.state.broadcaster) {
          return callback?.({ error: "No active live broadcast" });
        }
        if (broadcastState.isBanned(socket.id)) {
          return callback?.({ error: "You have been banned" });
        }

        broadcastState.addSpeakerRequest(socket.id, name);

        // Notify broadcaster of new speaker request
        const broadcasterSocket = io.sockets.sockets.get(
          broadcastState.state.broadcaster,
        );
        if (broadcasterSocket) {
          broadcasterSocket.emit("speakerRequest", {
            socketId: socket.id,
            name,
          });
        }

        callback?.({ success: true });
      } catch (err) {
        callback?.({ error: err.message });
      }
    });

    // ─── Guest speaker: cancel speak request ──────────────────────────────────
    socket.on("cancelSpeakRequest", (_, callback) => {
      try {
        broadcastState.removeSpeakerRequest(socket.id);

        // Notify broadcaster
        const broadcasterSocket = io.sockets.sockets.get(
          broadcastState.state.broadcaster,
        );
        if (broadcasterSocket) {
          broadcasterSocket.emit("speakerRequestCancelled", {
            socketId: socket.id,
          });
        }

        callback?.({ success: true });
      } catch (err) {
        callback?.({ error: err.message });
      }
    });

    // ─── Admin: respond to speaker request ─────────────────────────────────────
    socket.on(
      "adminRespondToSpeaker",
      async ({ targetSocketId, action, adminSecret }, callback) => {
        try {
          if (!isAdmin(adminSecret)) {
            return callback?.({ error: "Unauthorized" });
          }

          const speakerRequest =
            broadcastState.state.speakerRequests.get(targetSocketId);
          if (!speakerRequest) {
            return callback?.({ error: "Speaker request not found" });
          }

          if (action === "reject") {
            broadcastState.removeSpeakerRequest(targetSocketId);
            const targetSocket = io.sockets.sockets.get(targetSocketId);
            if (targetSocket) {
              targetSocket.emit("speakRequestRejected");
            }
          } else if (action === "allow-solo" || action === "allow-everyone") {
            const mode = action === "allow-solo" ? "solo" : "everyone";
            broadcastState.addActiveSpeaker(
              targetSocketId,
              speakerRequest.name,
              mode,
            );
            const targetSocket = io.sockets.sockets.get(targetSocketId);
            if (targetSocket) {
              targetSocket.emit("speakRequestApproved", { mode });
            }
            // Notify broadcaster of updated speakers
            const broadcasterSocket = io.sockets.sockets.get(
              broadcastState.state.broadcaster,
            );
            if (broadcasterSocket) {
              broadcasterSocket.emit(
                "activeSpeakersUpdate",
                broadcastState.getActiveSpeakers(),
              );
            }
          }

          callback?.({ success: true });
        } catch (err) {
          callback?.({ error: err.message });
        }
      },
    );

    // ─── Guest speaker: produce audio ─────────────────────────────────────────
    socket.on("speakerProduce", async ({ kind, rtpParameters }, callback) => {
      try {
        const speaker = broadcastState.state.activeSpeakers.get(socket.id);
        if (!speaker) {
          return callback?.({ error: "Not an approved speaker" });
        }

        const transports = broadcastState.state.transports.get(socket.id);
        if (!transports?.send) {
          return callback?.({ error: "Send transport not found" });
        }

        const producer = await transports.send.produce({
          kind,
          rtpParameters,
          ...mediasoupConfig.producerOptions,
        });

        broadcastState.setSpeakerProducer(socket.id, producer);

        // Emit based on speaker mode
        if (speaker.mode === "everyone") {
          // Emit to ALL including broadcaster so admin hears the guest too
          // Speaker doesn't need to hear themselves
          io.sockets.sockets.forEach((s) => {
            if (s.id !== socket.id) {
              s.emit("guestSpeakerStarted", {
                producerId: producer.id,
                speakerName: speaker.name,
              });
            }
          });
        } else if (speaker.mode === "solo") {
          // Emit only to broadcaster
          const broadcasterSocket = io.sockets.sockets.get(
            broadcastState.state.broadcaster,
          );
          if (broadcasterSocket) {
            broadcasterSocket.emit("guestSpeakerStarted", {
              producerId: producer.id,
              speakerName: speaker.name,
            });
          }
        }

        callback?.({ producerId: producer.id });
      } catch (err) {
        callback?.({ error: err.message });
      }
    });

    // ─── Admin: mute speaker ──────────────────────────────────────────────────
    socket.on(
      "adminMuteSpeaker",
      async ({ targetSocketId, adminSecret }, callback) => {
        if (!isAdmin(adminSecret))
          return callback?.({ error: "Unauthorized" });
        try {
          const speaker =
            broadcastState.state.activeSpeakers.get(targetSocketId);
          if (!speaker)
            return callback?.({ error: "Speaker not found" });

          if (broadcastState.state.livekitMode && !speaker.producer) {
            speaker.muted = !speaker.muted;
            io.to(targetSocketId).emit(speaker.muted ? "speakerMuted" : "speakerUnmuted");
            return callback?.({ success: true, muted: speaker.muted });
          }

          if (!speaker.producer)
            return callback?.({ error: "Speaker not found" });

          if (speaker.producer.paused) {
            await speaker.producer.resume();
            io.to(targetSocketId).emit("speakerUnmuted");
            callback?.({ success: true, muted: false });
          } else {
            await speaker.producer.pause();
            io.to(targetSocketId).emit("speakerMuted");
            callback?.({ success: true, muted: true });
          }
        } catch (err) {
          callback?.({ error: err.message });
        }
      },
    );

    // ─── Admin: remove speaker ────────────────────────────────────────────────
    socket.on(
      "adminRemoveSpeaker",
      async ({ targetSocketId, adminSecret }, callback) => {
        try {
          if (!isAdmin(adminSecret)) {
            return callback?.({ error: "Unauthorized" });
          }

          broadcastState.removeActiveSpeaker(targetSocketId);

          const targetSocket = io.sockets.sockets.get(targetSocketId);
          if (targetSocket) {
            targetSocket.emit("removedFromStage");
          }

          // Notify broadcaster of updated speakers
          const broadcasterSocket = io.sockets.sockets.get(
            broadcastState.state.broadcaster,
          );
          if (broadcasterSocket) {
            broadcasterSocket.emit(
              "activeSpeakersUpdate",
              broadcastState.getActiveSpeakers(),
            );
          }

          callback?.({ success: true });
        } catch (err) {
          callback?.({ error: err.message });
        }
      },
    );

    // ─── Speaker: stop speaking ───────────────────────────────────────────────
    socket.on("speakerStopped", async (_, callback) => {
      try {
        const speaker = broadcastState.state.activeSpeakers.get(socket.id);
        if (speaker) {
          broadcastState.removeActiveSpeaker(socket.id);

          // Notify broadcaster of updated speakers
          const broadcasterSocket = io.sockets.sockets.get(
            broadcastState.state.broadcaster,
          );
          if (broadcasterSocket) {
            broadcasterSocket.emit(
              "activeSpeakersUpdate",
              broadcastState.getActiveSpeakers(),
            );
          }
        }
        callback?.({ success: true });
      } catch (err) {
        callback?.({ error: err.message });
      }
    });

    // ─── Admin: ban user ──────────────────────────────────────────────────────
    socket.on(
      "adminBanUser",
      async ({ targetSocketId, adminSecret }, callback) => {
        try {
          if (!isAdmin(adminSecret)) {
            return callback?.({ error: "Unauthorized" });
          }

          broadcastState.banSocket(targetSocketId);

          // Force disconnect the banned user
          const targetSocket = io.sockets.sockets.get(targetSocketId);
          if (targetSocket) {
            targetSocket.disconnect();
          }

          // Notify broadcaster
          const broadcasterSocket = io.sockets.sockets.get(
            broadcastState.state.broadcaster,
          );
          if (broadcasterSocket) {
            broadcasterSocket.emit("userBanned", { socketId: targetSocketId });
          }

          callback?.({ success: true });
        } catch (err) {
          callback?.({ error: err.message });
        }
      },
    );

    // ─── Connect transport by specific ID (for guest consumers) ──────────────
    socket.on(
      "connectTransportById",
      async ({ transportId, dtlsParameters }, callback) => {
        try {
          // Find the transport across all stored transports for this socket
          const transports =
            broadcastState.state.transports.get(socket.id) || {};
          let found = null;
          for (const t of Object.values(transports)) {
            if (t && t.id === transportId) {
              found = t;
              break;
            }
          }
          if (!found) throw new Error("Transport not found: " + transportId);
          await found.connect({ dtlsParameters });
          callback({ success: true });
        } catch (err) {
          callback({ error: err.message });
        }
      },
    );

    socket.on("resumeConsumer", async ({ consumerId }, callback) => {
      try {
        let foundConsumer = null;

        broadcastState.state.consumers.forEach((consumer) => {
          if (consumer.id === consumerId) {
            foundConsumer = consumer;
          }
        });

        if (!foundConsumer) {
          return callback({ error: "Consumer not found" });
        }

        await foundConsumer.resume();

        callback({ success: true });
      } catch (err) {
        callback({ error: err.message });
      }
    });

    // ─── Consume a guest speaker's producer ───────────────────────────────────
    // Different from 'consume' which always uses the main broadcaster's producer
    // This lets listeners consume a specific producerId (guest speaker)
    socket.on(
      "consumeGuest",
      async ({ producerId, rtpCapabilities }, callback) => {
        try {
          const canConsume = await mediasoupManager.canConsume({
            producerId,
            rtpCapabilities,
          });
          if (!canConsume)
            return callback({
              error: "Cannot consume guest — incompatible codec",
            });

          // Get or create a recv transport for this socket
          // We need a second recv transport since the first is already consuming the main broadcast
          const { transport: newTransport, params } =
            await mediasoupManager.createWebRtcTransport();

          // Store as 'recv2' so it doesn't overwrite the main recv transport
          const existing = broadcastState.state.transports.get(socket.id) || {};
          broadcastState.state.transports.set(socket.id, {
            ...existing,
            recv2: newTransport,
          });

          // Override connectTransport to handle recv2
          // The client sends direction:'recv' so we need to intercept
          // Actually store with unique key and handle in connectTransport
          const consumer = await newTransport.consume({
            producerId,
            rtpCapabilities,
            paused: false,
          });

          // Store guest consumer for cleanup
          broadcastState.state.consumers.set(`guest_${consumer.id}`, consumer);
          newTransport.on("routerclose", () => {
            broadcastState.state.consumers.delete(`guest_${consumer.id}`);
            newTransport.close();
          });

          callback({
            id: consumer.id,
            producerId: consumer.producerId,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            consumerId: consumer.id,
            transportParams: params,
          });
        } catch (err) {
          callback({ error: err.message });
        }
      },
    );

    // ─── Get current status (for reconnecting clients) ────────────────────────
    socket.on("getStatus", (_, callback) => {
      callback(broadcastState.getStatus());
    });

    // ─── Archive analytics tracking ─────────────────────────────────────────
    socket.on("archiveListenStart", ({ key, title, duration, clientId }) => {
      if (!key) return;
      analytics.startArchiveListen({
        socketId: socket.id,
        key,
        title,
        duration,
        name: socket.data.name || "Listener",
        clientId: clientId || socket.data.clientId || socket.id,
      });
    });

    socket.on("archiveListenProgress", ({ key, title, currentTime, duration, clientId }) => {
      if (!key) return;
      analytics.updateArchiveProgress({
        socketId: socket.id,
        key,
        title,
        currentTime,
        duration,
        name: socket.data.name || "Listener",
        clientId: clientId || socket.data.clientId || socket.id,
      });
    });

    socket.on("archiveListenStop", () => {
      analytics.stopArchiveListen(socket.id);
    });

    socket.on("sermonShared", ({ key, title }) => {
      if (!key) return;
      analytics.recordShare(key, title);
    });

    socket.on("adminGetAnalytics", async ({ adminSecret } = {}, callback) => {
      if (!isAdmin(adminSecret) && !socket.data.isHost) {
        return callback?.({ error: "Unauthorized" });
      }
      await emitAdminAnalytics(io, socket);
      callback?.({ success: true });
    });

    // ─── Check if broadcast is available ──────────────────────────────────────
    socket.on("checkBroadcastAvailable", (_, callback) => {
      const status = broadcastState.getStatus();
      callback({ isLive: status.isLive });
    });

    // ─── Disconnect cleanup ───────────────────────────────────────────────────
    socket.on("disconnect", () => {
      analytics.stopArchiveListen(socket.id);
      // Close all transports for this socket
      const transports = broadcastState.state.transports.get(socket.id);

      if (transports) {
        Object.values(transports).forEach((transport) => {
          try {
            transport?.close();
          } catch (err) {
            console.error("[cleanup] Transport close error:", err.message);
          }
        });

        broadcastState.state.transports.delete(socket.id);
      }

      // Close consumer
      const consumer = broadcastState.state.consumers.get(socket.id);

      if (consumer) {
        try {
          consumer.close();
        } catch (err) {
          console.error("[cleanup] Consumer close error:", err.message);
        }

        broadcastState.state.consumers.delete(socket.id);
      }

      // Close broadcaster producer
      if (
        broadcastState.state.producer &&
        socket.id === broadcastState.state.broadcaster
      ) {
        try {
          broadcastState.state.producer.close();
        } catch (err) {
          console.error("[cleanup] Producer close error:", err.message);
        }

        broadcastState.state.producer = null;
      }

      const listener = broadcastState.state.listeners.get(socket.id);
      const speaker = broadcastState.state.activeSpeakers.get(socket.id);

      // If the broadcaster disconnects — in LiveKit mode, keep live across phone lock-screen socket drops!
      if (socket.id === broadcastState.state.broadcaster) {
        if (broadcastState.state.livekitMode) {
          console.warn("[socket] LiveKit broadcaster socket dropped — starting grace check (screen off / network switch)");
          const disconnectedId = socket.id;
          clearTimeout(_broadcasterGraceTimer);
          const scheduleCheck = () => {
            _broadcasterGraceTimer = setTimeout(async () => {
              if (!broadcastState.state.isLive || !broadcastState.state.livekitMode) return;
              if (broadcastState.state.broadcaster !== disconnectedId) return; // Admin already reconnected
              const stillInLiveKit = await isLiveKitBroadcasterStillActive();
              if (stillInLiveKit) {
                console.log("[socket] LiveKit broadcaster still streaming in kgc-live — keeping broadcast alive");
                scheduleCheck();
                return;
              }
              console.warn("[socket] LiveKit broadcaster left room — ending broadcast");
              broadcastState.state.livekitMode = false;
              broadcastState.endBroadcast();
              io.emit("broadcastEnded", { reason: "broadcaster_disconnected" });
              io.emit("broadcastStatus", broadcastState.getStatus());
              io.emit("chatPauseStatus", broadcastState.getChatPauseStatus());
            }, 30000);
          };
          scheduleCheck();
        } else {
          console.warn("[socket] Broadcaster disconnected — ending broadcast");
          stopRecording().catch(console.error);
          broadcastState.endBroadcast();
          io.emit("broadcastEnded", { reason: "broadcaster_disconnected" });
          io.emit("broadcastStatus", broadcastState.getStatus());
          io.emit("chatPauseStatus", broadcastState.getChatPauseStatus());
        }
      } else {
        broadcastState.removeListener(socket.id);
        if (listener) {
          io.emit("listenersUpdate", {
            count: broadcastState.getListeners().length,
            listeners: broadcastState.getListeners(),
          });
          scheduleAdminAnalyticsPush(io, 300);
        }

        // If a speaker disconnects, remove them from active speakers
        if (speaker) {
          broadcastState.removeActiveSpeaker(socket.id);
          const broadcasterSocket = io.sockets.sockets.get(
            broadcastState.state.broadcaster,
          );
          if (broadcasterSocket) {
            broadcasterSocket.emit(
              "activeSpeakersUpdate",
              broadcastState.getActiveSpeakers(),
            );
          }
        }
      }

      console.log(`[socket] Disconnected: ${socket.id}`);
    });
  });
};