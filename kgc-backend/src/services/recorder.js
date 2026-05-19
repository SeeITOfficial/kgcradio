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
          channels: 1,
          payloadType: 100,
          parameters: {},
          rtcpFeedback: [],
        },
      ],
      headerExtensions: [],
    },
    paused: false,
  });

  // 3. Connect transport to FFmpeg's listening port
  const ffmpegPort = 20000;
  const rtcpPort = 20001;

  await transport.connect({
    ip: "127.0.0.1",
    port: ffmpegPort,
    rtcpPort,
  });

  // 4. Build output file path
  const sessionId = uuidv4();
  const timestamp = dayjs().format("YYYY-MM-DD_HH-mm");
  const filename = `sermon_${timestamp}_${sessionId.slice(0, 8)}.opus`;
  const localPath = path.join(
    process.env.RECORDINGS_DIR || "./recordings",
    filename,
  );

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
    "1",
    localPath,
  ];

  const ffmpeg = spawn("ffmpeg", ffmpegArgs);

  ffmpeg.stderr.on("data", (data) => {
    // FFmpeg logs to stderr even for info — only log errors
    const msg = data.toString();
    if (msg.includes("Error") || msg.includes("error")) {
      console.error("[ffmpeg]", msg);
    }
  });

  ffmpeg.on("close", (code) => {
    console.log(`[recorder] FFmpeg exited with code ${code}`);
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

  // 1. Gracefully stop FFmpeg (SIGTERM → finishes writing)
  ffmpeg.kill("SIGTERM");
  await new Promise((resolve) => {
    ffmpeg.on("close", resolve);
    setTimeout(() => {
      try {
        ffmpeg.kill("SIGKILL");
      } catch {}
      resolve();
    }, 5000);
  });

  // 2. Close mediasoup resources
  try {
    consumer.close();
  } catch {}
  try {
    transport.close();
  } catch {}

  // 3. Calculate duration
  const durationSeconds = Math.round((Date.now() - startTime) / 1000);
  const fileSize = fs.existsSync(localPath) ? fs.statSync(localPath).size : 0;

  console.log(
    `[recorder] Recording finalized — session: ${sessionId}, duration: ${formatDuration(durationSeconds)}, size: ${formatSize(fileSize)}, path: ${localPath}`,
  );

  // 4. If cancelled within grace period, discard without uploading
  if (discard) {
    try { fs.unlinkSync(localPath); } catch {}
    console.log('[recorder] Recording discarded (cancelled within grace period)');
    return { sessionId, filename, durationSeconds, fileSize, discarded: true };
  }

  // 4. Upload to Cloudflare R2 in background (don't block the response)
  // Use a Promise-based approach with timeout protection instead of setImmediate
  const uploadPromise = (async () => {
    try {
      console.log(`[recorder] Upload starting for ${filename}`);

      const rawTitle = sermonTitle || buildDefaultTitle();
      const title = rawTitle.replace(/[^\x20-\x7E]/g, '').replace(/[\r\n]/g, ' ').trim().slice(0, 200);
      const r2Key = `sermons/${dayjs().format("YYYY/MM")}/${filename}`;

      // Upload with timeout (30s should be sufficient for sermon files)
      const uploadPromiseWithTimeout = Promise.race([
        uploadToR2({
          key: r2Key,
          localPath,
          contentType: "audio/ogg",
          metadata: {
            title,
            duration: String(durationSeconds),
            recordedAt: new Date().toISOString(),
            sessionId,
          },
        }),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Upload timeout after 30s")),
            30000,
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
  const channels = codec.channels || 1;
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