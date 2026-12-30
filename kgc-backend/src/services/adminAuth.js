// src/services/adminAuth.js
// Shared Admin PIN token generation and verification helpers

const crypto = require("crypto");

function getSecrets() {
  return {
    ADMIN_PIN: process.env.ADMIN_PIN || "",
    ADMIN_SECRET: process.env.ADMIN_SECRET || "",
    TOKEN_SECRET: process.env.ADMIN_TOKEN_SECRET || "change_this_token_secret",
    TOKEN_TTL_MS: 8 * 60 * 60 * 1000,
  };
}

function generateToken() {
  const { TOKEN_SECRET } = getSecrets();
  const payload = JSON.stringify({ ts: Date.now() });
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("hex");
  return Buffer.from(payload).toString("base64") + "." + sig;
}

function verifyToken(token) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  try {
    const { TOKEN_SECRET, TOKEN_TTL_MS } = getSecrets();
    const payload = Buffer.from(parts[0], "base64").toString("utf-8");
    const expectedSig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("hex");
    if (parts[1].length !== expectedSig.length) return false;
    if (!crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expectedSig))) return false;
    const { ts } = JSON.parse(payload);
    return Date.now() - ts < TOKEN_TTL_MS;
  } catch {
    return false;
  }
}

function isAdmin(tokenOrSecret) {
  if (!tokenOrSecret) return false;
  const { ADMIN_SECRET } = getSecrets();
  return (!!ADMIN_SECRET && tokenOrSecret === ADMIN_SECRET) || verifyToken(tokenOrSecret);
}

function isAdminRequest(req) {
  const tokenHeader = req.headers?.["x-admin-token"];
  const secretHeader = req.headers?.["x-admin-secret"];
  const bodySecret = req.body?.adminSecret;
  return isAdmin(tokenHeader) || isAdmin(secretHeader) || isAdmin(bodySecret);
}

module.exports = {
  generateToken,
  verifyToken,
  isAdmin,
  isAdminRequest,
};
