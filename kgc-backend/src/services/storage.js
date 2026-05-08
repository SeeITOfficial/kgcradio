// src/services/storage.js
// Cloudflare R2 = S3-compatible object storage
// Free tier: 10GB storage, 1M read ops/month — more than enough for audio
// At 14MB/hour × 2 messages/day × 365 days = ~10GB/year — perfectly within free tier

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')
const fs = require('fs')
const path = require('path')

// R2 uses S3 API but with a different endpoint URL
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
})

const BUCKET = process.env.R2_BUCKET_NAME || 'kgc-sermons'

// ─── Upload local file to R2 ─────────────────────────────────────────────────
async function uploadToR2({ key, localPath, contentType = 'audio/ogg', metadata = {} }) {
  const fileBuffer = fs.readFileSync(localPath)

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: fileBuffer,
    ContentType: contentType,
    Metadata: {
      ...metadata,
      // All metadata values must be strings
      uploadedAt: new Date().toISOString(),
    },
  }))

  return `${process.env.R2_PUBLIC_URL}/${key}`
}

// ─── List all sermons ─────────────────────────────────────────────────────────
async function listSermons({ limit = 50, cursor = null } = {}) {
  const params = {
    Bucket: BUCKET,
    Prefix: 'sermons/',
    MaxKeys: limit,
  }
  if (cursor) params.ContinuationToken = cursor

  const response = await s3.send(new ListObjectsV2Command(params))

  // Fetch metadata for each object to get title, duration, etc.
  const sermons = await Promise.all(
    (response.Contents || []).map(async (obj) => {
      try {
        const head = await s3.send(new HeadObjectCommand({
          Bucket: BUCKET,
          Key: obj.Key,
        }))

        return {
          key: obj.Key,
          filename: path.basename(obj.Key),
          size: obj.Size,
          sizeMB: (obj.Size / 1048576).toFixed(2),
          lastModified: obj.LastModified,
          title: head.Metadata?.title || path.basename(obj.Key, '.opus'),
          duration: head.Metadata?.duration ? parseInt(head.Metadata.duration) : null,
          recordedAt: head.Metadata?.recordedat || obj.LastModified,
          streamUrl: `${process.env.R2_PUBLIC_URL}/${obj.Key}`,
          // Download URL with Content-Disposition header (forces download)
          downloadUrl: `${process.env.R2_PUBLIC_URL}/${obj.Key}?download=1`,
        }
      } catch {
        return null
      }
    })
  )

  return {
    sermons: sermons.filter(Boolean).sort((a, b) =>
      new Date(b.recordedAt) - new Date(a.recordedAt)
    ),
    hasMore: response.IsTruncated,
    nextCursor: response.NextContinuationToken || null,
  }
}

// ─── Get presigned download URL (time-limited, direct download) ──────────────
// Use this instead of public URLs if you want download tracking
async function getPresignedUrl(key, expiresIn = 3600) {
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${path.basename(key)}"`,
  })
  return getSignedUrl(s3, command, { expiresIn })
}

// ─── Delete a sermon ─────────────────────────────────────────────────────────
async function deleteSermon(key) {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
}

// ─── Update sermon metadata (rename, etc.) ───────────────────────────────────
// R2/S3 doesn't support in-place metadata updates — must copy + delete
async function updateSermonTitle(key, newTitle) {
  const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    CopySource: `${BUCKET}/${key}`,
    MetadataDirective: 'REPLACE',
    ContentType: head.ContentType,
    Metadata: {
      ...head.Metadata,
      title: newTitle,
    },
  }))
}

// ─── Delete local temp file ───────────────────────────────────────────────────
function deleteLocalFile(filePath) {
  try {
    fs.unlinkSync(filePath)
  } catch (err) {
    console.warn('[storage] Could not delete local file:', err.message)
  }
}

module.exports = {
  uploadToR2,
  listSermons,
  getPresignedUrl,
  deleteSermon,
  updateSermonTitle,
  deleteLocalFile,
}
