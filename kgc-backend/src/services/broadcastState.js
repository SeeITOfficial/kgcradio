// src/services/broadcastState.js
// Single source of truth for the live broadcast session
// One broadcast at a time — simple, no DB needed

const { v4: uuidv4 } = require('uuid')
const fs = require('fs')
const path = require('path')
const { putJsonToR2, getJsonFromR2 } = require('./storage')

const DATA_DIR = path.join(__dirname, '../../data')
const CHAT_FILE = path.join(DATA_DIR, 'chat-history.json')
const MOD_FILE = path.join(DATA_DIR, 'chat-moderation.json')
const R2_CHAT_KEY = 'chat/history.json'
const R2_MOD_KEY = 'chat/moderation.json'

// In-memory state (chat & moderation persisted to disk + Cloudflare R2)
const state = {
  isLive: false,
  sessionId: null,
  startedAt: null,
  broadcaster: null,        // socket.id of the admin broadcasting
  producer: null,           // mediasoup producer
  consumers: new Map(),     // socketId → mediasoup consumer
  listeners: new Map(),     // socketId → { name, clientId, isHost, joinedAt }
  messages: [],             // persisted forever
  transports: new Map(),    // socketId → { send: transport, recv: transport }
  speakerRequests: new Map(),     // socketId → { name, requestedAt }
  activeSpeakers: new Map(),      // socketId → { name, mode: 'solo'|'everyone', producer: null }
  bannedIps: new Set(),           // Set of banned IPs
  chatBannedClients: new Map(),   // clientId → { clientId, name, ip, bannedAt }
  chatPaused: { paused: false, mode: null, pausedUntil: null },
}

let _chatSaveTimer = null
let _modSaveTimer = null
let _pauseTimer = null

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
}

function saveChatHistory() {
  try {
    ensureDataDir()
    fs.writeFileSync(CHAT_FILE, JSON.stringify(state.messages))
  } catch (err) {
    console.warn('[chat] Local save error:', err.message)
  }
  clearTimeout(_chatSaveTimer)
  _chatSaveTimer = setTimeout(() => {
    putJsonToR2(R2_CHAT_KEY, state.messages).catch((err) =>
      console.warn('[chat] R2 sync error:', err.message)
    )
  }, 1500)
}

function saveModeration() {
  const payload = {
    bannedIps: Array.from(state.bannedIps),
    chatBannedClients: Array.from(state.chatBannedClients.values()),
  }
  try {
    ensureDataDir()
    fs.writeFileSync(MOD_FILE, JSON.stringify(payload, null, 2))
  } catch (err) {
    console.warn('[mod] Local save error:', err.message)
  }
  clearTimeout(_modSaveTimer)
  _modSaveTimer = setTimeout(() => {
    putJsonToR2(R2_MOD_KEY, payload).catch((err) =>
      console.warn('[mod] R2 sync error:', err.message)
    )
  }, 1000)
}

async function initPersistentChat() {
  // 1. Load local disk cache first
  try {
    if (fs.existsSync(CHAT_FILE)) {
      const localMsgs = JSON.parse(fs.readFileSync(CHAT_FILE, 'utf-8'))
      if (Array.isArray(localMsgs)) state.messages = localMsgs
    }
    if (fs.existsSync(MOD_FILE)) {
      const localMod = JSON.parse(fs.readFileSync(MOD_FILE, 'utf-8'))
      if (Array.isArray(localMod?.bannedIps)) localMod.bannedIps.forEach((ip) => state.bannedIps.add(ip))
      if (Array.isArray(localMod?.chatBannedClients)) {
        localMod.chatBannedClients.forEach((c) => { if (c?.clientId) state.chatBannedClients.set(c.clientId, c) })
      }
    }
  } catch (err) {
    console.warn('[chat] Local load warning:', err.message)
  }

  // 2. Hydrate from Cloudflare R2 (with 4s timeout so boot never stalls)
  try {
    const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('R2 timeout')), 4000))])
    const r2Msgs = await withTimeout(getJsonFromR2(R2_CHAT_KEY))
    if (Array.isArray(r2Msgs) && r2Msgs.length > 0) {
      const byId = new Map()
      for (const m of r2Msgs) if (m?.id) byId.set(m.id, m)
      for (const m of state.messages) if (m?.id) byId.set(m.id, m)
      state.messages = Array.from(byId.values()).sort((a, b) => a.timestamp - b.timestamp)
      console.log(`[chat] Loaded ${state.messages.length} persisted messages from R2`)
    }
    const r2Mod = await withTimeout(getJsonFromR2(R2_MOD_KEY))
    if (r2Mod) {
      if (Array.isArray(r2Mod.bannedIps)) r2Mod.bannedIps.forEach((ip) => state.bannedIps.add(ip))
      if (Array.isArray(r2Mod.chatBannedClients)) {
        r2Mod.chatBannedClients.forEach((c) => { if (c?.clientId) state.chatBannedClients.set(c.clientId, c) })
      }
    }
  } catch (err) {
    console.warn('[chat] R2 load warning:', err.message)
  }
}

// ─── Broadcast controls ───────────────────────────────────────────────────────
function startBroadcast(socketId) {
  state.isLive = true
  state.sessionId = uuidv4()
  state.startedAt = Date.now()
  state.broadcaster = socketId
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

  if (state.chatPaused.paused && state.chatPaused.mode === 'live') {
    state.chatPaused = { paused: false, mode: null, pausedUntil: null }
  }

  return session
}

// ─── Listener management ──────────────────────────────────────────────────────
function addListener(socketId, name, clientId = null, isHost = false) {
  state.listeners.set(socketId, {
    name,
    clientId,
    isHost,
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
      clientId: info.clientId || null,
      isHost: !!info.isHost,
      name: info.name,
      joinedAt: info.joinedAt,
    }))
}

// ─── Messages ────────────────────────────────────────────────────────────────
function addMessage({ socketId, clientId = null, name, text, isHost = false }) {
  const msg = {
    id: uuidv4(),
    socketId,
    clientId,
    name,
    isHost: !!isHost,
    text: text
      .replace(/<[^>]*>/g, '')
      .replace(/[\u200B-\u200D\uFEFF\u202A-\u202E]/g, '')
      .slice(0, 300),
    timestamp: Date.now(),
  }

  state.messages.push(msg)
  saveChatHistory()

  return msg
}

function getMessageById(msgId) {
  return state.messages.find((m) => m.id === msgId) || null
}

function deleteMessage(msgId) {
  const idx = state.messages.findIndex((m) => m.id === msgId)
  if (idx !== -1) {
    state.messages.splice(idx, 1)
    saveChatHistory()
    return true
  }
  return false
}

// ─── Chat Moderation (Ban + Pause) ───────────────────────────────────────────
function banFromChat({ clientId, name, ip }) {
  const key = clientId || ip
  if (!key) return null
  const entry = {
    clientId: key,
    name: name || 'Listener',
    ip: ip || null,
    bannedAt: Date.now(),
  }
  state.chatBannedClients.set(key, entry)
  saveModeration()
  return entry
}

function unbanFromChat(clientId) {
  const removed = state.chatBannedClients.delete(clientId)
  if (removed) saveModeration()
  return removed
}

function isChatBanned(clientId, ip) {
  if (clientId && state.chatBannedClients.has(clientId)) return true
  if (ip) {
    for (const entry of state.chatBannedClients.values()) {
      if (entry.ip === ip) return true
    }
  }
  return false
}

function getChatBannedList() {
  return Array.from(state.chatBannedClients.values())
}

function setChatPause({ paused, mode = null, durationMinutes = 0 }, onAutoResume) {
  clearTimeout(_pauseTimer)
  _pauseTimer = null
  if (!paused) {
    state.chatPaused = { paused: false, mode: null, pausedUntil: null }
    return getChatPauseStatus()
  }
  const pausedUntil = mode === 'timed' && durationMinutes > 0
    ? Date.now() + durationMinutes * 60 * 1000
    : null
  state.chatPaused = { paused: true, mode: mode || 'live', pausedUntil }
  if (pausedUntil) {
    _pauseTimer = setTimeout(() => {
      state.chatPaused = { paused: false, mode: null, pausedUntil: null }
      onAutoResume?.(getChatPauseStatus())
    }, durationMinutes * 60 * 1000)
  }
  return getChatPauseStatus()
}

function getChatPauseStatus() {
  if (state.chatPaused.paused && state.chatPaused.pausedUntil && Date.now() >= state.chatPaused.pausedUntil) {
    state.chatPaused = { paused: false, mode: null, pausedUntil: null }
  }
  return { ...state.chatPaused }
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
  initPersistentChat,
  startBroadcast,
  endBroadcast,
  addListener,
  removeListener,
  getListeners,
  addMessage,
  getMessageById,
  deleteMessage,
  banFromChat,
  unbanFromChat,
  isChatBanned,
  getChatBannedList,
  setChatPause,
  getChatPauseStatus,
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