// src/index.js
// Entry point — boots Fastify + Socket.IO + mediasoup
// Run: node src/index.js

require("dotenv").config();
const Fastify = require("fastify");
const { Server } = require("socket.io");
const fs = require("fs");
const { spawnSync } = require("child_process");

const { startWorkers } = require("./services/mediasoupManager");
const { initPersistentChat } = require("./services/broadcastState");
const { initAnalytics } = require("./services/analytics");
const { isAdminRequest } = require("./services/adminAuth");
const setupSocket = require("./services/socketHandler");
const sermonRoutes = require("./routes/sermons");
const { saveSubscription, removeSubscription, sendNotificationToAll } = require("./services/pushNotifications");

const PORT = parseInt(process.env.PORT) || 4000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";

async function main() {
  const isLiveKitMode = !!(
    process.env.LIVEKIT_URL &&
    process.env.LIVEKIT_API_KEY &&
    process.env.LIVEKIT_API_SECRET
  );

  // 1. Ensure recordings dir exists & hydrate persisted chat/moderation from R2
  const recordingsDir = process.env.RECORDINGS_DIR || "./recordings";
  if (!fs.existsSync(recordingsDir))
    fs.mkdirSync(recordingsDir, { recursive: true });
  await initPersistentChat();
  await initAnalytics();

  if (!isLiveKitMode) {
    // Validate FFmpeg exists before booting mediasoup recorder
    const ffmpegCheck = spawnSync("ffmpeg", ["-version"]);
    if (ffmpegCheck.error) {
      console.error("[boot] FFmpeg is not installed or not in PATH");
      process.exit(1);
    }

    // 2. Start mediasoup workers (must happen before any WebRTC)
    console.log("[boot] Starting mediasoup workers...");
    await startWorkers();
  } else {
    console.log("[boot] LiveKit mode enabled — skipping mediasoup/FFmpeg");
  }

  // 3. Boot Fastify
  const fastify = Fastify({
    logger: {
      level: process.env.NODE_ENV === "production" ? "warn" : "info",
    },
    // Increase body size limit for uploaded audio/sermons
    bodyLimit: 160 * 1024 * 1024,
  });

  // 4. CORS
  await fastify.register(require("@fastify/cors"), {
    origin: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
    credentials: true,
  });

  // 5. Multipart (recordings, WhatsApp voice notes, sermon uploads up to 150MB)
  await fastify.register(require("@fastify/multipart"), {
    limits: {
      fileSize: 150 * 1024 * 1024,
      files: 1,
    },
  });

  // Fallback if Web Share Target hits the network without SW interception
  fastify.post("/share-target", async (_req, reply) => {
    return reply.redirect(303, "/?shared=1");
  });

  // 5b. Serve built frontend (kgc-backend/public in prod, client/dist in local dev)
  const path = require("path");
  const backendPublicDir = path.resolve(__dirname, "../public");
  const clientDistDir = path.resolve(__dirname, "../../client/dist");
  const staticRoot = fs.existsSync(backendPublicDir) ? backendPublicDir : clientDistDir;
  if (fs.existsSync(staticRoot)) {
    await fastify.register(require("@fastify/static"), {
      root: staticRoot,
      prefix: "/",
    });
    fastify.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api") && !req.url.startsWith("/socket.io")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ message: `Route ${req.method}:${req.url} not found`, error: "Not Found", statusCode: 404 });
    });
  }

  // 6. API routes — all prefixed with /api
  await fastify.register(sermonRoutes, { prefix: "/api" });

  // Push notification routes
  fastify.get("/api/vapid-public-key", async (req, reply) => {
    reply.send({ publicKey: process.env.VAPID_PUBLIC_KEY });
  });

  fastify.post("/api/push/subscribe", async (req, reply) => {
    const subscription = req.body;
    if (!subscription?.endpoint) return reply.code(400).send({ error: "Invalid subscription" });
    const role = isAdminRequest(req) ? "admin" : "listener";
    saveSubscription(subscription, role);
    reply.code(201).send({ ok: true, role });
  });

  fastify.post("/api/push/unsubscribe", async (req, reply) => {
    const { endpoint } = req.body;
    if (endpoint) removeSubscription(endpoint);
    reply.send({ ok: true });
  });

  fastify.post("/api/push/notify-live", async (req, reply) => {
    if (!isAdminRequest(req)) return reply.code(403).send({ error: "Forbidden" });
    const { title, message, countdown } = req.body || {};
    const payload = {
      title: title || "KIM Churches Radio",
      body: message || "Admin is now live!",
      url: process.env.FRONTEND_URL || "https://radio.gospelmentors.org",
      countdown: countdown || 0,
    };
    sendNotificationToAll(payload).catch(console.error);
    reply.send({ ok: true });
  });

  fastify.post("/api/push/cancel-live", async (req, reply) => {
    if (!isAdminRequest(req)) return reply.code(403).send({ error: "Forbidden" });
    const { stopRecording } = require("./services/recorder");
    // Stop recording and discard — don't upload
    try { await stopRecording(null, true); } catch {}
    console.log("[admin] Live cancelled within grace period — recording discarded");
    reply.send({ ok: true });
  });

  // 7. Socket.IO attached to Fastify's server
  const io = new Server(fastify.server, {
    cors: {
      origin: true,
      methods: ["GET", "POST"],
      credentials: true,
    },
    // Tune for Uganda's network conditions:
    pingTimeout: 60000, // 60s before considering connection dead
    pingInterval: 25000, // heartbeat every 25s
    transports: ["websocket", "polling"], // polling fallback for restrictive networks
    // Reduce memory usage — we don't need massive buffers
    maxHttpBufferSize: 1e5, // 100KB
  });

  setupSocket(io);

  // 9. Start listening
  await fastify.listen({ port: PORT, host: "0.0.0.0" });

  console.log(`
╔════════════════════════════════════════════════════════════╗
║   KIM Churches — Radio Backend                             ║
╠════════════════════════════════════════════════════════════╣
║  HTTP  →  http://localhost:${PORT}           ║
║  WS    →  ws://localhost:${PORT}             ║
╚════════════════════════════════════════════════════════════╝
  `);
  console.log(`[boot] Frontend origin: ${FRONTEND_URL}`);
  console.log(`[boot] Node ${process.version}`);
  console.log(`[boot] Ready.`);

  // 10. Graceful shutdown
  const shutdown = async (signal) => {
    console.log(`[shutdown] ${signal} received — shutting down gracefully`);
    await fastify.close();
    console.log("[shutdown] HTTP server closed");
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Catch unhandled errors — don't crash silently
  process.on("uncaughtException", (err) => {
    console.error("[uncaughtException]", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[unhandledRejection]", reason);
  });
}

main().catch((err) => {
  console.error("[boot] Fatal error:", err);
  process.exit(1);
});