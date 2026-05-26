// src/routes/sermons.js
// REST endpoints for the sermon archive
// These are simple HTTP routes — no WebRTC involved

const { listSermons, deleteSermon, updateSermonTitle, getPresignedUrl, getStreamUrl } = require('../services/storage')
const broadcastState = require('../services/broadcastState')
const { getRecordingSize } = require('../services/recorder')

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'dev_secret_change_me'

module.exports = async function sermonRoutes(fastify) {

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

// ─── Admin auth middleware ─────────────────────────────────────────────────────
async function requireAdmin(req, reply) {
  const secret = req.headers['x-admin-secret'] || req.query.secret
  if (secret !== ADMIN_SECRET) {
    reply.code(401).send({ error: 'Unauthorized' })
  }
}