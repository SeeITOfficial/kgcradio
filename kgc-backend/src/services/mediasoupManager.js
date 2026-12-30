const config = require("../config/mediasoup");

let mediasoup = null;
let worker = null;
let router = null;

async function startWorkers() {
  mediasoup = require("mediasoup");
  worker = await mediasoup.createWorker(config.workerSettings);

  worker.on("died", (error) => {
    console.error(`[mediasoup] Worker ${worker.pid} died`, error);
    process.exit(1);
  });

  console.log(`[mediasoup] Worker ${worker.pid} started`);
}

// Single router — all transports (WebRTC + plain RTP) share the same router.
// This is critical: the plain transport for FFmpeg must consume from the same
// router where the broadcaster's producer lives.
async function getRouter() {
  if (!router) {
    router = await worker.createRouter(config.routerOptions);
    console.log(`[mediasoup] Router created for worker ${worker.pid}`);
  }
  return router;
}

async function createWebRtcTransport() {
  const r = await getRouter();

  const transport = await r.createWebRtcTransport(
    config.webRtcTransportOptions,
  );

  transport.on("routerclose", () => transport.close());

  return {
    transport,
    params: {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    },
  };
}

async function createPlainTransport() {
  const r = await getRouter();
  return r.createPlainTransport(config.plainTransportOptions);
}

async function getRtpCapabilities() {
  const r = await getRouter();
  return r.rtpCapabilities;
}

async function canConsume({ producerId, rtpCapabilities }) {
  const r = await getRouter();
  return r.canConsume({ producerId, rtpCapabilities });
}

module.exports = {
  startWorkers,
  getRouter,
  createWebRtcTransport,
  createPlainTransport,
  getRtpCapabilities,
  canConsume,
};