// src/index.js
// Entry point — boots Fastify + Socket.IO + mediasoup
// Run: node src/index.js

require("dotenv").config();
const Fastify = require("fastify");
const { Server } = require("socket.io");
const fs = require("fs");
const { spawnSync } = require("child_process");

const { startWorkers } = require("./services/mediasoupManager");
const setupSocket = require("./services/socketHandler");
const sermonRoutes = require("./routes/sermons");

const PORT = parseInt(process.env.PORT) || 4000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";

async function main() {
  // 1. Ensure recordings dir exists
  const recordingsDir = process.env.RECORDINGS_DIR || "./recordings";
  if (!fs.existsSync(recordingsDir))
    fs.mkdirSync(recordingsDir, { recursive: true });

  // Validate FFmpeg exists before booting
  const ffmpegCheck = spawnSync("ffmpeg", ["-version"]);

  if (ffmpegCheck.error) {
    console.error(
      "[boot] FFmpeg is not installed or not in PATH"
    );
    process.exit(1);
  }

  // 2. Start mediasoup workers (must happen before any WebRTC)
  console.log("[boot] Starting mediasoup workers...");
  await startWorkers();

  // 3. Boot Fastify
  const fastify = Fastify({
    logger: {
      level: process.env.NODE_ENV === "production" ? "warn" : "info",
    },
    // Increase body size limit for potential future uploads
    bodyLimit: 10 * 1024 * 1024,
  });

  // 4. CORS
  await fastify.register(require("@fastify/cors"), {
    origin: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
    credentials: true,
  });

  // 5. Multipart (if you add manual upload later)
  await fastify.register(require("@fastify/multipart"));

  // 6. API routes — all prefixed with /api
  await fastify.register(sermonRoutes, { prefix: "/api" });

  // 7. Use Fastify's native HTTP server
  const httpServer = fastify.server;

  // 8. Socket.IO
  const io = new Server(httpServer, {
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
  await fastify.ready();

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`
╔═══════════════════════════════════════════╗
║   Kingdom Gospel Church — Radio Backend   ║
╠═══════════════════════════════════════════╣
║  HTTP  →  http://localhost:${PORT}           ║
║  WS    →  ws://localhost:${PORT}             ║
╚═══════════════════════════════════════════╝
    `);
    console.log(`[boot] Frontend origin: ${FRONTEND_URL}`);
    console.log(`[boot] Node ${process.version}`);
    console.log(`[boot] Ready.`);
  });

  // 10. Graceful shutdown
  const shutdown = async (signal) => {
    console.log(`[shutdown] ${signal} received — shutting down gracefully`);
    httpServer.close(() => {
      console.log("[shutdown] HTTP server closed");
      process.exit(0);
    });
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
