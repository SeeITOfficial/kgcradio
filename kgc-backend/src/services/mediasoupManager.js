const mediasoup = require("mediasoup");
const config = require("../config/mediasoup");

let workers = [];
let workerIndex = 0;
const routers = new Map();

async function startWorkers() {
  for (let i = 0; i < config.numWorkers; i++) {
    const worker = await mediasoup.createWorker(config.workerSettings);

    worker.on("died", (error) => {
      console.error(`[mediasoup] Worker ${worker.pid} died`, error);
      process.exit(1);
    });

    workers.push(worker);

    console.log(`[mediasoup] Worker ${worker.pid} started`);
  }
}

function getWorker() {
  const worker = workers[workerIndex];

  workerIndex = (workerIndex + 1) % workers.length;

  return worker;
}

async function getRouter() {
  const worker = getWorker();

  if (routers.has(worker.pid)) {
    return routers.get(worker.pid);
  }

  const router = await worker.createRouter(config.routerOptions);

  routers.set(worker.pid, router);

  console.log(`[mediasoup] Router created for worker ${worker.pid}`);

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