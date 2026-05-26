// src/services/recorder.js
// Receives raw RTP from mediasoup via plain transport
// FFmpeg ingests it → records to .opus → uploads to R2
//
// Why plain RTP (not WebRTC)?
// FFmpeg doesn't support DTLS (WebRTC encryption layer)
// mediasoup lets us tap the decrypted RTP internally before it goes anywhere

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");
const dayjs = require("dayjs");
const { createPlainTransport } = require("./mediasoupManager");
const { uploadToR2, deleteLocalFile } = require("./storage");

// Active recording session (one at a time — church only has one broadcast)
let activeRecording = null;

// ─── Start recording ─────────────────────────────────────────────────────────
async function startRecording(producer) {
  if (activeRecording) {
    console.warn("[recorder] Already recording — ignoring start");
    return;
  }

  // 1. Create plain RTP transport (internal, loopback only)
  const transport = await createPlainTransport();
  console.log(`[recorder] Created plain transport: ${transport.id}`);

  // 2. Consume the broadcaster's producer via plain RTP
  //    This gives us a direct RTP tap into the audio stream
  const consumer = await transport.consume({
    producerId: producer.id,
    rtpCapabilities: {
      codecs: [
        {
          mimeType: "audio/opus",
          kind: "audio",
          clockRate: 48000,
          channels: 2,
          payloadType: 100,
          parameters: {},
          rtcpFeedback: [],
        },
      ],
      headerExtensions: [],
    },
    paused: false,
  });
  console.log(`[recorder] Created consumer from producer: ${consumer.id}`);

  // 3. Connect transport to FFmpeg's listening port
  const ffmpegPort = 20000;
  const rtcpPort = 20001;

  await transport.connect({
    ip: "127.0.0.1",
    port: ffmpegPort,
    rtcpPort,
  });
  console.log(
    `[recorder] Transport connected to FFmpeg (port ${ffmpegPort}, RTCP ${rtcpPort})`,
  );

  // 4. Build output file path
  const sessionId = uuidv4();
  const timestamp = dayjs().format("YYYY-MM-DD_HH-mm");
  const filename = `sermon_${timestamp}_${sessionId.slice(0, 8)}.opus`;
  const recordingsDir = process.env.RECORDINGS_DIR || "./recordings";

  // Ensure recordings directory exists
  if (!fs.existsSync(recordingsDir)) {
    try {
      fs.mkdirSync(recordingsDir, { recursive: true });
      console.log(`[recorder] Created recordings directory: ${recordingsDir}`);
    } catch (err) {
      console.error(
        `[recorder] Failed to create recordings directory: ${err.message}`,
      );
      throw err;
    }
  }

  const localPath = path.join(recordingsDir, filename);

  // 5. Spawn FFmpeg
  //
  // Input: raw RTP on UDP (from mediasoup plain transport)
  // Output: Opus in OGG container at 32kbps
  //
  // Bitrate math:
  //   32kbps × 3600s = ~14.4 MB/hour (incredible for a sermon)
  //   WhatsApp voice = 32kbps — this is equivalent quality
  //
  // -vbr on    → variable bitrate (silence uses near 0kbps — saves more space)
  // -compression_level 10 → max compression without quality loss
  // -application voip  → optimizes codec for speech (not music)
  const sdpContent = buildSdp(ffmpegPort, consumer.rtpParameters);
  const sdpPath = localPath.replace(".opus", ".sdp");
  fs.writeFileSync(sdpPath, sdpContent);
  console.log(`[recorder] SDP file written to: ${sdpPath}`);

  const ffmpegArgs = [
    "-protocol_whitelist",
    "file,rtp,udp",
    "-f",
    "sdp",
    "-i",
    sdpPath,
    "-acodec",
    "libopus",
    "-b:a",
    "32k",
    "-vbr",
    "on",
    "-compression_level",
    "10",
    "-application",
    "voip",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-flush_packets",
    "1",
    localPath,
  ];

  const ffmpeg = spawn("ffmpeg", ffmpegArgs);
  console.log(`[recorder] FFmpeg spawned with PID ${ffmpeg.pid}`);
  console.log(`[recorder] Output file: ${localPath}`);

  ffmpeg.stderr.on("data", (data) => {
    const msg = data.toString();
    console.log("[ffmpeg] stderr:", msg.trim());
  });

  ffmpeg.stdout.on("data", (data) => {
    const msg = data.toString();
    console.log("[ffmpeg] stdout:", msg.trim());
  });

  ffmpeg.on("error", (err) => {
    console.error("[ffmpeg] Process error:", err.message);
  });

  ffmpeg.on("close", (code) => {
    console.log(`[recorder] FFmpeg exited with code ${code}`);
    if (code !== 0) {
      console.error(`[recorder] FFmpeg exited with error code ${code}`);
    }
    // Clean up SDP file
    try {
      fs.unlinkSync(sdpPath);
    } catch {}
  });

  activeRecording = {
    sessionId,
    filename,
    localPath,
    startTime: Date.now(),
    transport,
    consumer,
    ffmpeg,
  };

  console.log(`[recorder] Recording started → ${filename}`);
  return sessionId;
}

// ─── Stop recording ───────────────────────────────────────────────────────────
async function stopRecording(sermonTitle = null, discard = false) {
  if (!activeRecording) return null;

  const {
    sessionId,
    filename,
    localPath,
    startTime,
    transport,
    consumer,
    ffmpeg,
  } = activeRecording;
  activeRecording = null;

  // 1. Close mediasoup resources FIRST so FFmpeg receives an RTP EOF
  //    and can flush + finalize the opus container cleanly on its own
  try { consumer.close(); } catch {}
  try { transport.close(); } catch {}

  // 2. Wait up to 8s for FFmpeg to detect RTP EOF and exit on its own.
  //    Send SIGTERM at 3s if still running, SIGKILL at 8s as last resort.
  await new Promise((resolve) => {
    const sigterm = setTimeout(() => {
      try { ffmpeg.kill("SIGTERM"); } catch {}
    }, 3000);
    const sigkill = setTimeout(() => {
      try { ffmpeg.kill("SIGKILL"); } catch {}
      resolve();
    }, 8000);
    ffmpeg.on("close", () => {
      clearTimeout(sigterm);
      clearTimeout(sigkill);
      resolve();
    });
  });

  // 3. Small delay to ensure OS flushes file buffers to disk
  await new Promise((res) => setTimeout(res, 500));

  // 4. Calculate duration
  const durationSeconds = Math.round((Date.now() - startTime) / 1000);
  const fileSize = fs.existsSync(localPath) ? fs.statSync(localPath).size : 0;

  console.log(
    `[recorder] Recording finalized — session: ${sessionId}, duration: ${formatDuration(durationSeconds)}, size: ${formatSize(fileSize)}, path: ${localPath}`,
  );

  // 4. If cancelled within grace period, discard without uploading
  if (discard) {
    try {
      fs.unlinkSync(localPath);
    } catch {}
    console.log(
      "[recorder] Recording discarded (cancelled within grace period)",
    );
    return { sessionId, filename, durationSeconds, fileSize, discarded: true };
  }

  // 5. Skip upload if file is empty
  if (fileSize === 0) {
    console.warn(`[recorder] Recording is 0 bytes — skipping upload, deleting local file`);
    try { fs.unlinkSync(localPath); } catch {}
    return { sessionId, filename, durationSeconds, fileSize, skipped: true };
  }

  // 6. Upload to Cloudflare R2 in background (don't block the response)
  // Use a Promise-based approach with timeout protection instead of setImmediate
  const uploadPromise = (async () => {
    try {
      console.log(`[recorder] Upload starting for ${filename}`);

      const rawTitle = sermonTitle || buildDefaultTitle();
      // R2/S3 metadata headers must be printable ASCII only, no control chars.
      // Extra: encode to latin-1 safe subset — replace anything outside 0x20-0x7E
      // and also strip characters that confuse HTTP header parsers.
      const title =
        rawTitle
          .normalize("NFD") // decompose accented chars
          .replace(/[\u0300-\u036f]/g, "") // strip diacritic combining marks
          .replace(/[^\x20-\x7E]/g, "") // strip remaining non-ASCII
          .replace(/[\r\n\t]/g, " ") // no control chars
          .replace(/\s+/g, " ") // collapse whitespace
          .trim()
          .slice(0, 150) || // conservative length limit
        "Sermon";
      const r2Key = `sermons/${dayjs().format("YYYY/MM")}/${filename}`;

      // Upload with timeout (30s should be sufficient for sermon files)
      const uploadPromiseWithTimeout = Promise.race([
        uploadToR2({
          key: r2Key,
          localPath,
          contentType: "audio/ogg; codecs=opus",
          metadata: {
            title,
            duration: String(durationSeconds),
            recordedAt: new Date().toISOString(),
            sessionId,
          },
        }),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Upload timeout after 3min")),
            180000,
          ),
        ),
      ]);

      await uploadPromiseWithTimeout;
      console.log(`[recorder] Upload succeeded → ${r2Key}`);

      // Delete local file only after successful upload
      deleteLocalFile(localPath);
      console.log(`[recorder] Local file cleaned up → ${localPath}`);
    } catch (err) {
      console.error(`[recorder] Upload failed for ${filename}: ${err.message}`);
      console.error("[recorder] Local file retained for recovery:", localPath);
    }
  })();

  // Attach error handler to prevent unhandled rejection
  uploadPromise.catch((err) => {
    console.error("[recorder] Unhandled upload rejection:", err.message);
  });

  return {
    sessionId,
    filename,
    durationSeconds,
    fileSize,
    title: sermonTitle || buildDefaultTitle(),
  };
}

// ─── Build SDP for FFmpeg to receive RTP ─────────────────────────────────────
// SDP = Session Description Protocol — tells FFmpeg what to expect on which port
function buildSdp(port, rtpParameters) {
  const codec = rtpParameters.codecs[0];
  const channels = codec.channels || 2;
  return [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=KIM Recording",
    "c=IN IP4 127.0.0.1",
    "t=0 0",
    `m=audio ${port} RTP/AVP ${codec.payloadType}`,
    `a=rtpmap:${codec.payloadType} opus/${codec.clockRate}/${channels}`,
    "a=fmtp:" + codec.payloadType + " minptime=10;useinbandfec=1",
    "a=recvonly",
    "",
  ].join("\r\n");
}

function buildDefaultTitle() {
  const hour = new Date().getHours();
  if (hour < 9)
    return `Early Morning Prayer — ${dayjs().format("MMMM D, YYYY")}`;
  if (hour < 12) return `Morning Devotion — ${dayjs().format("MMMM D, YYYY")}`;
  if (hour < 17) return `Afternoon Message — ${dayjs().format("MMMM D, YYYY")}`;
  return `Evening Broadcast — ${dayjs().format("MMMM D, YYYY")}`;
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function getRecordingSize() {
  if (!activeRecording) return 0;
  try {
    const stats = require("fs").statSync(activeRecording.localPath);
    return stats.size;
  } catch {
    return 0;
  }
}

module.exports = { startRecording, stopRecording, getRecordingSize };