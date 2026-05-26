// src/config/mediasoup.js
// mediasoup worker + router configuration
// Tuned for audio-only broadcast with low CPU overhead

module.exports = {
  // Single worker — audio-only SFU, one worker is plenty.
  // Multiple workers cause split-router bugs (plain RTP transport
  // for FFmpeg lands on different router than the producer).
  numWorkers: 1,

  workerSettings: {
    logLevel: 'warn',
    logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    rtcMinPort: 40000,
    rtcMaxPort: 49999,
  },

  routerOptions: {
    mediaCodecs: [
      {
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
      },
    ],
  },

  // What the broadcaster sends UP to the server
  producerOptions: {
    encodings: [
      {
        maxBitrate: 32000,    // 32 kbps — clear speech, ~14MB/hour
        // For reference: WhatsApp voice calls use ~32kbps, this is equivalent
      },
    ],
  },

  // What listeners receive FROM the server
  // SFU model: server forwards ONE stream to ALL listeners
  // This is the key — broadcaster sends once, server fans out
  webRtcTransportOptions: {
    listenIps: [
      {
        ip: process.env.MEDIASOUP_LISTEN_IP || '0.0.0.0',
        announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP || null,
      },
    ],
    enableUdp: true,
    enableTcp: true,          // TCP fallback for firewalled users (common in Uganda)
    preferUdp: true,
    initialAvailableOutgoingBitrate: 600000,
  },

  // Plain RTP transport for FFmpeg recording
  // FFmpeg can't do WebRTC/DTLS — we use plain RTP internally
  plainTransportOptions: {
    listenIp: {
      ip: '127.0.0.1',        // local only — FFmpeg runs on same machine
      announcedIp: null,
    },
    rtcpMux: false,
    comedia: false,
  },
}