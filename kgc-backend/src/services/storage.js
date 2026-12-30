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
  CopyObjectCommand,
} = require("@aws-sdk/client-s3");

const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const fs = require("fs");
const path = require("path");

// ─────────────────────────────────────────────────────────────────────────────
// R2 Client
// ─────────────────────────────────────────────────────────────────────────────

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

const BUCKET = process.env.R2_BUCKET_NAME || "kgc-sermons";

// ─────────────────────────────────────────────────────────────────────────────
// Upload local file to R2
// ─────────────────────────────────────────────────────────────────────────────

async function uploadToR2({
  key,
  localPath,
  contentType = "audio/ogg",
  metadata = {},
}) {
  const fileStream = fs.createReadStream(localPath);
  const fileSize = fs.statSync(localPath).size;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: fileStream,
      ContentLength: fileSize,
      ContentType: contentType,
      Metadata: {
        ...metadata,
        uploadedAt: new Date().toISOString(),
      },
    }),
  );

  return `${process.env.R2_PUBLIC_URL}/${key}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// List all sermons
// ─────────────────────────────────────────────────────────────────────────────

async function listSermons({ limit = 50, cursor = null } = {}) {
  console.log("[storage] Listing sermons...");

  const params = {
    Bucket: BUCKET,
    Prefix: "sermons/",
    MaxKeys: limit,
  };

  if (cursor) {
    params.ContinuationToken = cursor;
  }

  try {
    const response = await s3.send(new ListObjectsV2Command(params));

    console.log(`[storage] Found ${response.Contents?.length || 0} objects`);

    const sermons = await Promise.all(
      (response.Contents || [])
        .filter((obj) => obj.Key && !obj.Key.endsWith("/"))
        .map(async (obj) => {
          let metadata = {};

          try {
            const head = await s3.send(
              new HeadObjectCommand({
                Bucket: BUCKET,
                Key: obj.Key,
              }),
            );

            metadata = head.Metadata || {};
          } catch (err) {
            console.warn(
              `[storage] Failed to fetch metadata for ${obj.Key}:`,
              err.message,
            );
          }

          return {
            key: obj.Key,
            filename: path.basename(obj.Key),

            // Metadata
            title:
              metadata.title || path.basename(obj.Key, path.extname(obj.Key)),

            speaker: metadata.speaker || null,
            category: metadata.category || null,
            duration: metadata.duration || null,
            uploadedAt: metadata.uploadedat || null,

            // File info
            size: obj.Size,
            lastModified: obj.LastModified,

            // Public URL
            url: `${process.env.R2_PUBLIC_URL}/${obj.Key}`,
          };
        }),
    );

    sermons.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));

    return {
      sermons,
      hasMore: response.IsTruncated || false,
      nextCursor: response.NextContinuationToken || null,
    };
  } catch (err) {
    console.error("[storage] Failed to list sermons:", err);

    return {
      sermons: [],
      hasMore: false,
      nextCursor: null,
      error: err.message,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Get presigned download URL
// ─────────────────────────────────────────────────────────────────────────────

async function getPresignedUrl(key, expiresIn = 3600, downloadFilename = null) {
  const safeName = (downloadFilename || path.basename(key)).replace(/["\r\n]/g, "");
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${safeName}"`,
  });

  return getSignedUrl(s3, command, { expiresIn });
}

// Presigned URL for inline streaming (no forced download)
async function getStreamUrl(key, expiresIn = 3600) {
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
  });

  return getSignedUrl(s3, command, { expiresIn });
}

// Fetch raw R2 object stream + metadata for direct audio link / Web Share file
async function getSermonObject(key) {
  return s3.send(
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
    }),
  );
}

async function putJsonToR2(key, data) {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: JSON.stringify(data),
      ContentType: "application/json",
    }),
  );
}

async function getJsonFromR2(key) {
  try {
    const res = await s3.send(
      new GetObjectCommand({
        Bucket: BUCKET,
        Key: key,
      }),
    );
    const chunks = [];
    for await (const chunk of res.Body) {
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch (err) {
    if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete a sermon
// ─────────────────────────────────────────────────────────────────────────────

async function deleteSermon(key) {
  await s3.send(
    new DeleteObjectCommand({
      Bucket: BUCKET,
      Key: key,
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Update sermon metadata (rename, etc.)
// R2/S3 requires copy + replace metadata
// ─────────────────────────────────────────────────────────────────────────────

async function updateSermonTitle(key, newTitle) {
  const head = await s3.send(
    new HeadObjectCommand({
      Bucket: BUCKET,
      Key: key,
    }),
  );

  await s3.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      CopySource: `${BUCKET}/${key}`,
      Key: key,
      MetadataDirective: "REPLACE",
      ContentType: head.ContentType,
      Metadata: {
        ...head.Metadata,
        title: newTitle,
      },
    }),
  );
}

async function updateLatestSermonCategory(category) {
  const { sermons } = await listSermons({ limit: 50 });
  if (!sermons || sermons.length === 0) {
    throw new Error("No sermons found to categorize");
  }
  const latest = sermons[0];
  const head = await s3.send(
    new HeadObjectCommand({
      Bucket: BUCKET,
      Key: latest.key,
    }),
  );

  await s3.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      CopySource: `${BUCKET}/${latest.key}`,
      Key: latest.key,
      MetadataDirective: "REPLACE",
      ContentType: head.ContentType,
      Metadata: {
        ...head.Metadata,
        category,
      },
    }),
  );
  return latest.key;
}

// ─────────────────────────────────────────────────────────────────────────────
// Delete local temp file
// ─────────────────────────────────────────────────────────────────────────────

function deleteLocalFile(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    console.warn("[storage] Could not delete local file:", err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

module.exports = {
  uploadToR2,
  listSermons,
  getPresignedUrl,
  getStreamUrl,
  getSermonObject,
  putJsonToR2,
  getJsonFromR2,
  deleteSermon,
  updateSermonTitle,
  updateLatestSermonCategory,
  deleteLocalFile,
};