// src/routes/sermons.js
// REST endpoints for the sermon archive
// These are simple HTTP routes — no WebRTC involved

const { uploadToR2, listSermons, deleteSermon, updateSermonTitle, updateLatestSermonCategory, getPresignedUrl, getStreamUrl, getSermonObject } = require('../services/storage')
const broadcastState = require('../services/broadcastState')
const analytics = require('../services/analytics')
const { generateToken, verifyToken } = require('../services/adminAuth')
const { getRecordingSize } = require('../services/recorder')
const { AccessToken } = require('livekit-server-sdk')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { pipeline } = require('stream')

let ffmpegBinary = 'ffmpeg'
try {
  const staticPath = require('ffmpeg-static')
  if (staticPath) ffmpegBinary = staticPath
} catch {}

const AUDIO_EXT_MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.webm': 'audio/webm',
  '.wav': 'audio/wav',
  '.amr': 'audio/amr',
  '.3gp': 'audio/3gpp',
}

function inferAudioExt(filename = '', mimetype = '') {
  const fileExt = path.extname(String(filename || '').toLowerCase())
  if (AUDIO_EXT_MIME[fileExt]) return fileExt
  const m = String(mimetype || '').toLowerCase()
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3'
  if (m.includes('mp4') || m.includes('m4a') || m.includes('x-m4a')) return '.m4a'
  if (m.includes('aac')) return '.aac'
  if (m.includes('wav')) return '.wav'
  if (m.includes('amr')) return '.amr'
  if (m.includes('3gpp')) return '.3gp'
  if (m.includes('opus')) return '.opus'
  if (m.includes('ogg')) return '.ogg'
  if (m.includes('webm')) return '.webm'
  return '.webm'
}

function probeAndMaybeTranscode({ inputPath, origExt, transcodeToMp3 }) {
  return new Promise((resolve) => {
    const outPath = transcodeToMp3 ? inputPath.replace(/\.[^.]+$/, '.mp3') : inputPath
    const args = transcodeToMp3
      ? ['-y', '-i', inputPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '64k', '-ac', '1', '-ar', '44100', '-f', 'mp3', outPath]
      : ['-i', inputPath]

    const ff = spawn(ffmpegBinary, args)
    let stderr = ''
    ff.stderr.on('data', (d) => { stderr += d.toString() })
    ff.on('error', () => resolve({ finalPath: inputPath, finalExt: origExt, durationSeconds: 0 }))
    ff.on('close', (code) => {
      const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      let durationSeconds = 0
      if (match) {
        durationSeconds = Math.round(
          parseInt(match[1], 10) * 3600 +
          parseInt(match[2], 10) * 60 +
          parseFloat(match[3])
        )
      }
      if (transcodeToMp3 && code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        resolve({ finalPath: outPath, finalExt: '.mp3', durationSeconds })
      } else {
        resolve({ finalPath: inputPath, finalExt: origExt, durationSeconds })
      }
    })
  })
}

function buildDownloadBaseName(key, metadata = {}, lastModified = null, queryName = '') {
  const rawTitle = (queryName || metadata.title || '').trim()
  const isGeneric = !rawTitle || /^live broadcast$/i.test(rawTitle) || /^sermon_\d{4}-/i.test(rawTitle)
  let chosen = rawTitle
  if (isGeneric) {
    const dt = new Date(metadata.uploadedat || metadata.recordedat || lastModified || Date.now())
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Kampala',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt).reduce((acc, p) => { acc[p.type] = p.value; return acc }, {})
    chosen = `Live Broadcast - ${fmt.year}-${fmt.month}-${fmt.day} ${fmt.hour}-${fmt.minute}`
  }
  return chosen
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'Live Broadcast'
}

const ADMIN_PIN = process.env.ADMIN_PIN || ''
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'dev_secret_change_me'

module.exports = async function sermonRoutes(fastify) {

  // POST /api/admin/verify — exchange PIN for a short-lived token
  // PIN never leaves the server; token is what the frontend stores
  fastify.post('/admin/verify', async (req, reply) => {
    const { pin } = req.body || {}
    if (!ADMIN_PIN) return reply.code(500).send({ error: 'ADMIN_PIN not configured' })
    if (!pin || pin !== ADMIN_PIN) {
      return reply.code(401).send({ error: 'Invalid PIN' })
    }
    return { token: generateToken() }
  })

  // GET /api/livekit/config — tells client whether LiveKit Cloud is active
  fastify.get('/livekit/config', async () => {
    const enabled = !!(
      process.env.LIVEKIT_URL &&
      process.env.LIVEKIT_API_KEY &&
      process.env.LIVEKIT_API_SECRET
    )
    return {
      enabled,
      url: enabled ? process.env.LIVEKIT_URL : null,
      room: 'kgc-live',
    }
  })

  // POST /api/livekit/token — mint a LiveKit room token
  fastify.post('/livekit/token', async (req, reply) => {
    const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env
    if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
      return reply.code(503).send({ error: 'LiveKit is not configured' })
    }

    const { identity, name, role = 'listener', mode = 'everyone', adminSecret, socketId } = req.body || {}
    const tokenHeader = req.headers['x-admin-token']
    const isAdminValid =
      (tokenHeader && verifyToken(tokenHeader)) ||
      (adminSecret && (adminSecret === ADMIN_SECRET || verifyToken(adminSecret)))

    if ((role === 'broadcaster' || role === 'solo-listener') && !isAdminValid) {
      return reply.code(403).send({ error: 'Unauthorized broadcaster' })
    }

    let approvedSpeakerMode = mode
    if (role === 'speaker') {
      const speaker = socketId && broadcastState.state.activeSpeakers.get(socketId)
      if (!speaker && !isAdminValid) {
        return reply.code(403).send({ error: 'Not an approved speaker' })
      }
      if (speaker?.mode) approvedSpeakerMode = speaker.mode
    }

    const targetRoom =
      role === 'solo-listener' || (role === 'speaker' && approvedSpeakerMode === 'solo')
        ? 'kgc-solo'
        : 'kgc-live'

    const canPublish = role === 'broadcaster' || role === 'speaker'
    const safeIdentity = (identity || `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`).slice(0, 64)

    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: safeIdentity,
      name: (name || 'Listener').slice(0, 64),
      ttl: '6h',
    })
    at.addGrant({
      roomJoin: true,
      room: targetRoom,
      canPublish,
      canSubscribe: true,
    })

    const token = await at.toJwt()
    return { token, url: LIVEKIT_URL, room: targetRoom }
  })

  // POST /api/sermons/upload — upload live recording, audio file, or WhatsApp voice note to R2
  fastify.post('/sermons/upload', {
    preHandler: requireAdmin,
  }, async (req, reply) => {
    try {
      const file = await req.file()
      if (!file) return reply.code(400).send({ error: 'Audio file required' })

      const title = (file.fields?.title?.value || 'Live Broadcast').trim()
      const speaker = (file.fields?.speaker?.value || 'Pastor Stephen Kimbowa').trim()
      const category = (file.fields?.category?.value || '').trim()
      const source = (file.fields?.source?.value || '').trim()
      let rawDur = (file.fields?.duration?.value || '').trim()
      if (rawDur.includes(':')) {
        const parts = rawDur.split(':').map((n) => parseInt(n, 10) || 0)
        rawDur = String(parts.length === 2 ? parts[0] * 60 + parts[1] : parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0)
      }
      let duration = parseInt(rawDur, 10) || 0

      const origExt = inferAudioExt(file.filename, file.mimetype)
      const now = new Date()
      const yyyy = now.getUTCFullYear()
      const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
      const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 16)
      const baseSlug = `sermon_${timestamp}_${crypto.randomBytes(3).toString('hex')}`
      const tmpDir = process.env.RECORDINGS_DIR || './recordings'
      if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })
      const tmpInputPath = path.join(tmpDir, `${baseSlug}${origExt}`)

      const buf = await file.toBuffer()
      fs.writeFileSync(tmpInputPath, buf)

      // Convert manual/WhatsApp non-MP3/M4A formats (like .opus, .ogg, .amr, .3gp, .wav, .webm) to universal .mp3
      // and probe exact duration whenever client didn't know it
      const isManual = source === 'manual' || source === 'whatsapp'
      const needsMp3Transcode = isManual && origExt !== '.mp3' && origExt !== '.m4a'
      let finalPath = tmpInputPath
      let finalExt = origExt
      if (needsMp3Transcode || duration <= 0) {
        const processed = await probeAndMaybeTranscode({
          inputPath: tmpInputPath,
          origExt,
          transcodeToMp3: needsMp3Transcode,
        })
        finalPath = processed.finalPath
        finalExt = processed.finalExt
        if (duration <= 0 && processed.durationSeconds > 0) {
          duration = processed.durationSeconds
        }
      }

      const key = `sermons/${yyyy}/${mm}/${baseSlug}${finalExt}`
      const finalMime = AUDIO_EXT_MIME[finalExt] || file.mimetype || 'audio/mpeg'
      const metadata = { title, speaker, duration: String(duration) }
      if (category) metadata.category = category

      const url = await uploadToR2({
        key,
        localPath: finalPath,
        contentType: finalMime,
        metadata,
      })
      try { fs.unlinkSync(tmpInputPath) } catch {}
      if (finalPath !== tmpInputPath) { try { fs.unlinkSync(finalPath) } catch {} }
      return { success: true, key, url, duration: String(duration), title, category }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/sermons — list all sermons
  // Query: ?limit=20&cursor=xxx
  fastify.get('/sermons', async (req, reply) => {
    try {
      console.log('[route] /sermons hit')

      const { limit = 20, cursor } = req.query

      const result = await listSermons({
        limit: parseInt(limit),
        cursor,
      })

      return result
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/sermons/:encodedKey/audio — direct shareable audio stream (CORS-safe, never expires)
  fastify.get('/sermons/:encodedKey/audio', async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const obj = await getSermonObject(key)
      const filename = path.basename(key)
      const ext = path.extname(filename).toLowerCase()
      const fallbackType = AUDIO_EXT_MIME[ext] || 'audio/ogg'
      reply.header('Content-Type', obj.ContentType || fallbackType)
      reply.header('Content-Disposition', `inline; filename="${filename}"`)
      if (obj.ContentLength) reply.header('Content-Length', obj.ContentLength)
      return reply.send(obj.Body)
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/sermons/:encodedKey/stream — get presigned URL for inline audio playback
  fastify.get('/sermons/:encodedKey/stream', async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const url = await getStreamUrl(key, 3600)
      return { url }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/sermons/:encodedKey/file — download sermon with proper title/date name in best universal format (.mp3)
  fastify.get('/sermons/:encodedKey/file', async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const obj = await getSermonObject(key)
      const baseName = buildDownloadBaseName(key, obj.Metadata, obj.LastModified, req.query?.name)
      const inline = req.query?.inline === '1'
      const disposition = inline ? 'inline' : 'attachment'
      if (!inline) {
        analytics.recordDownload(key, baseName, req.ip)
      }

      if (req.query?.format === 'original' || key.endsWith('.mp3')) {
        const origExt = path.extname(key) || '.opus'
        const fileName = `${baseName}${origExt}`
        reply.header('Content-Type', obj.ContentType || AUDIO_EXT_MIME[origExt] || 'audio/ogg')
        reply.header('Content-Disposition', `${disposition}; filename="${fileName}"`)
        if (obj.ContentLength) reply.header('Content-Length', obj.ContentLength)
        return reply.send(obj.Body)
      }

      const fileName = `${baseName}.mp3`
      reply.header('Content-Type', 'audio/mpeg')
      reply.header('Content-Disposition', `${disposition}; filename="${fileName}"`)

      const origExt = path.extname(key).toLowerCase()
      const formatMap = { '.webm': 'webm', '.ogg': 'ogg', '.opus': 'ogg', '.wav': 'wav', '.aac': 'aac', '.amr': 'amr' }
      const inputFormat = formatMap[origExt]

      const ffArgs = ['-loglevel', 'error']
      if (inputFormat) ffArgs.push('-f', inputFormat)
      ffArgs.push('-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-b:a', '64k', '-ac', '1', '-ar', '44100', '-f', 'mp3', 'pipe:1')
      const ff = spawn(ffmpegBinary, ffArgs)

      ff.on('error', (err) => {
        console.error('[download] FFmpeg spawn error:', err.message)
      })
      ff.stderr.on('data', (d) => {
        const msg = d.toString().trim()
        if (msg) console.warn('[download] ffmpeg:', msg)
      })

      pipeline(obj.Body, ff.stdin, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.code !== 'EPIPE') {
          console.warn('[download] Input pipeline error:', err.message)
        }
        try { ff.stdin.end() } catch {}
      })

      req.raw.on('close', () => {
        try { ff.kill('SIGKILL') } catch {}
      })

      return reply.send(ff.stdout)
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/sermons/:key/download — get download URL with proper title/date & universal MP3 format
  // The key is base64-encoded to handle slashes in S3 keys
  fastify.get('/sermons/:encodedKey/download', async (req, reply) => {
    try {
      const encodedKey = req.params.encodedKey
      const key = Buffer.from(encodedKey, 'base64').toString('utf-8')
      const obj = await getSermonObject(key)
      const baseName = buildDownloadBaseName(key, obj.Metadata, obj.LastModified, req.query?.name)
      return {
        url: `/api/sermons/${encodedKey}/file`,
        filename: `${baseName}.mp3`,
        originalUrl: await getPresignedUrl(key, 3600, `${baseName}${path.extname(key) || '.opus'}`),
      }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // DELETE /api/sermons/:encodedKey — delete a sermon (admin only)
  fastify.delete('/sermons/:encodedKey', {
    preHandler: requireAdmin,
  }, async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      await deleteSermon(key)
      return { success: true }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // PATCH /api/sermons/latest-category — tag the most recent sermon with a category
  fastify.patch('/sermons/latest-category', {
    preHandler: requireAdmin,
  }, async (req, reply) => {
    try {
      const { category } = req.body || {}
      if (!category?.trim()) return reply.code(400).send({ error: 'Category required' })
      const key = await updateLatestSermonCategory(category.trim())
      return { success: true, key, category: category.trim() }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // PATCH /api/sermons/:encodedKey — rename a sermon (admin only)
  fastify.patch('/sermons/:encodedKey', {
    preHandler: requireAdmin,
  }, async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const { title } = req.body
      if (!title?.trim()) return reply.code(400).send({ error: 'Title required' })
      await updateSermonTitle(key, title.trim())
      return { success: true }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // POST /api/sermons/:encodedKey/share — track a sermon share
  fastify.post('/sermons/:encodedKey/share', async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const title = (req.body?.title || '').trim()
      analytics.recordShare(key, title)
      return { success: true }
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/admin/analytics — full admin analytics snapshot
  fastify.get('/admin/analytics', {
    preHandler: requireAdmin,
  }, async (_req, reply) => {
    try {
      let sermonsList = []
      try {
        const res = await listSermons({ limit: 100 })
        sermonsList = res?.sermons || []
      } catch {}
      const onlineListeners = broadcastState.getListeners().filter((l) => !l.isHost)
      return analytics.getSnapshot({
        sermonsList,
        onlineListeners,
        isLive: broadcastState.state.isLive,
      })
    } catch (err) {
      reply.code(500).send({ error: err.message })
    }
  })

  // GET /api/status — current broadcast status
  fastify.get('/status', async (_req, _reply) => {
    const status = broadcastState.getStatus()
    return { ...status, recordingSize: getRecordingSize() }
  })

  // GET /api/health — server health check
  fastify.get('/health', async () => {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: Math.round(process.uptime()),
    }
  })
}

// ─── Admin auth middleware ────────────────────────────────────────────────────
// Accepts either a valid token (new flow) or the raw ADMIN_SECRET (socket.io
// events from main.js still use VITE_ADMIN_SECRET at build time — acceptable
// since socket events are not HTTP and harder to intercept than bundle inspection)
async function requireAdmin(req, reply) {
  const token = req.headers['x-admin-token']
  const secret = req.headers['x-admin-secret'] || req.query.secret

  if (token && verifyToken(token)) return
  if (secret && secret === ADMIN_SECRET) return

  reply.code(401).send({ error: 'Unauthorized' })
}