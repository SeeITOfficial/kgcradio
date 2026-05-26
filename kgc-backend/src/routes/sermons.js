// src/routes/sermons.js
// REST endpoints for the sermon archive
// These are simple HTTP routes — no WebRTC involved

const { listSermons, deleteSermon, updateSermonTitle, getPresignedUrl, getStreamUrl } = require('../services/storage')
const broadcastState = require('../services/broadcastState')
const { getRecordingSize } = require('../services/recorder')
const crypto = require('crypto')

const ADMIN_PIN = process.env.ADMIN_PIN || ''
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'dev_secret_change_me'
const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'change_this_token_secret'
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000 // 8 hours

// ─── Token helpers ────────────────────────────────────────────────────────────
function generateToken() {
  const payload = JSON.stringify({ ts: Date.now() })
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
  return Buffer.from(payload).toString('base64') + '.' + sig
}

function verifyToken(token) {
  if (!token) return false
  const parts = token.split('.')
  if (parts.length !== 2) return false
  try {
    const payload = Buffer.from(parts[0], 'base64').toString('utf-8')
    const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex')
    if (!crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expectedSig))) return false
    const { ts } = JSON.parse(payload)
    return (Date.now() - ts) < TOKEN_TTL_MS
  } catch {
    return false
  }
}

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

  // GET /api/sermons/:key/download — get presigned download URL
  // The key is base64-encoded to handle slashes in S3 keys
  fastify.get('/sermons/:encodedKey/download', async (req, reply) => {
    try {
      const key = Buffer.from(req.params.encodedKey, 'base64').toString('utf-8')
      const url = await getPresignedUrl(key, 3600)
      return { url }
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