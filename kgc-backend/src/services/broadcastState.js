// src/services/broadcastState.js
// Single source of truth for the live broadcast session
// One broadcast at a time — simple, no DB needed

const { v4: uuidv4 } = require('uuid')

// In-memory state (resets on server restart — acceptable for broadcast)
const state = {
  isLive: false,
  sessionId: null,
  startedAt: null,
  broadcaster: null,        // socket.id of the admin broadcasting
  producer: null,           // mediasoup producer
  consumers: new Map(),     // socketId → mediasoup consumer
  listeners: new Map(),     // socketId → { name, joinedAt }
  messages: [],             // last 100 messages in memory
  transports: new Map(),    // socketId → { send: transport, recv: transport }
  speakerRequests: new Map(),     // socketId → { name, requestedAt }
  activeSpeakers: new Map(),      // socketId → { name, mode: 'solo'|'everyone', producer: null }
  bannedIps: new Set(),           // Set of banned IPs
}

// ─── Broadcast controls ───────────────────────────────────────────────────────
function startBroadcast(socketId) {
  state.isLive = true
  state.sessionId = uuidv4()
  state.startedAt = Date.now()
  state.broadcaster = socketId
  state.messages = []
  return state.sessionId
}

function endBroadcast() {
  const listenerCount = state.broadcaster && state.listeners.has(state.broadcaster)
    ? state.listeners.size - 1
    : state.listeners.size

  const session = {
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    durationSeconds: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    listenerCount,
  }

  state.isLive = false
  state.livekitMode = false
  state.sessionId = null
  state.startedAt = null
  state.broadcaster = null

  // Close and clear all consumers
  state.consumers.forEach((consumer) => {
    try { consumer.close() } catch {}
  })
  state.consumers.clear()

  // Close all transports
  state.transports.forEach((transportMap) => {
    Object.values(transportMap).forEach((t) => {
      try { t?.close() } catch {}
    })
  })
  state.transports.clear()

  if (state.producer) {
    try { state.producer.close() } catch {}
    state.producer = null
  }

  // Clean up speaker state
  state.activeSpeakers.forEach((speaker) => {
    if (speaker.producer) {
      try { speaker.producer.close() } catch {}
    }
  })
  state.activeSpeakers.clear()
  state.speakerRequests.clear()

  return session
}

// ─── Listener management ──────────────────────────────────────────────────────
function addListener(socketId, name) {
  state.listeners.set(socketId, {
    name,
    joinedAt: Date.now(),
  })
}

function removeListener(socketId) {
  state.listeners.delete(socketId)
  // Clean up their mediasoup resources
  const consumer = state.consumers.get(socketId)
  if (consumer) {
    try { consumer.close() } catch {}
    state.consumers.delete(socketId)
  }
  const transports = state.transports.get(socketId)
  if (transports) {
    try { transports.send?.close() } catch {}
    try { transports.recv?.close() } catch {}
    state.transports.delete(socketId)
  }
}

function getListeners() {
  return Array.from(state.listeners.entries())
    .filter(([id]) => id !== state.broadcaster)
    .map(([id, info]) => ({
      socketId: id,
      name: info.name,
      joinedAt: info.joinedAt,
    }))
}

// ─── Messages ────────────────────────────────────────────────────────────────
function addMessage({ socketId, name, text }) {
  const msg = {
    id: uuidv4(),
    socketId,
    name,
    text: text
      .replace(/<[^>]*>/g, '')
      .replace(/[\u200B-\u200D\uFEFF\u202A-\u202E]/g, '')
      .slice(0, 300),
    timestamp: Date.now(),
  }

  state.messages.push(msg)

  // Keep last 50 messages in memory
  if (state.messages.length > 50) state.messages.shift()

  return msg
}

function deleteMessage(msgId) {
  const idx = state.messages.findIndex((m) => m.id === msgId)
  if (idx !== -1) state.messages.splice(idx, 1)
}

// ─── Guest speaker management ────────────────────────────────────────────────
function addSpeakerRequest(socketId, name) {
  state.speakerRequests.set(socketId, {
    name,
    requestedAt: Date.now(),
  })
}

function removeSpeakerRequest(socketId) {
  state.speakerRequests.delete(socketId)
}

function addActiveSpeaker(socketId, name, mode) {
  state.speakerRequests.delete(socketId)

  state.activeSpeakers.set(socketId, {
    name,
    mode,
    producer: null,
  })
}

function removeActiveSpeaker(socketId) {
  const speaker = state.activeSpeakers.get(socketId)

  if (speaker?.producer) {
    try { speaker.producer.close() } catch {}
  }

  state.activeSpeakers.delete(socketId)
}

function setSpeakerProducer(socketId, producer) {
  const speaker = state.activeSpeakers.get(socketId)

  if (speaker) {
    speaker.producer = producer
  }
}

function banSocket(socketId, ip) {
  if (ip) {
    state.bannedIps.add(ip)
  }

  state.listeners.delete(socketId)
  removeActiveSpeaker(socketId)
  state.speakerRequests.delete(socketId)

  // Clean up their mediasoup resources
  const consumer = state.consumers.get(socketId)

  if (consumer) {
    try { consumer.close() } catch {}
    state.consumers.delete(socketId)
  }

  const transports = state.transports.get(socketId)

  if (transports) {
    try { transports.send?.close() } catch {}
    try { transports.recv?.close() } catch {}
    state.transports.delete(socketId)
  }
}

function isBanned(ip) {
  return state.bannedIps.has(ip)
}

function getSpeakerRequests() {
  return Array.from(state.speakerRequests.entries()).map(([id, info]) => ({
    socketId: id,
    name: info.name,
    requestedAt: info.requestedAt,
  }))
}

function getActiveSpeakers() {
  return Array.from(state.activeSpeakers.entries()).map(([id, info]) => ({
    socketId: id,
    name: info.name,
    mode: info.mode,
  }))
}

// ─── Getters ──────────────────────────────────────────────────────────────────
function getStatus() {
  const listenerCount = state.broadcaster && state.listeners.has(state.broadcaster)
    ? state.listeners.size - 1
    : state.listeners.size

  return {
    isLive: state.isLive,
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    listenerCount,
    durationSeconds: state.startedAt ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
  }
}

module.exports = {
  state,
  startBroadcast,
  endBroadcast,
  addListener,
  removeListener,
  getListeners,
  addMessage,
  deleteMessage,
  getStatus,
  addSpeakerRequest,
  removeSpeakerRequest,
  addActiveSpeaker,
  removeActiveSpeaker,
  setSpeakerProducer,
  banSocket,
  isBanned,
  getSpeakerRequests,
  getActiveSpeakers,
}