// src/services/analytics.js
// Tracks real-time & persisted archive sermon listening, downloads, shares,
// total unique listeners, Uganda (EAT UTC+3) peak listening hours, and 5/10 online Go-Live milestones.

const fs = require("fs");
const path = require("path");
const { getJsonFromR2, putJsonToR2 } = require("./storage");

const ANALYTICS_FILE = path.join(__dirname, "../../data/analytics.json");
const R2_ANALYTICS_KEY = "analytics/stats.json";
const MAX_KNOWN_CLIENT_IDS = 10000;
const MILESTONE_COOLDOWN_MS = 15 * 60 * 1000;

function formatHourLabel(h) {
  const hr = ((h % 24) + 24) % 24;
  const period = hr < 12 ? "AM" : "PM";
  const h12 = hr % 12 || 12;
  return `${h12} ${period}`;
}

function getKampalaHourInfo(dateMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Kampala",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  })
    .formatToParts(new Date(dateMs))
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});
  const hour = Math.min(23, Math.max(0, parseInt(parts.hour, 10) || 0));
  const dateHourKey = `${parts.year}-${parts.month}-${parts.day}-${String(hour).padStart(2, "0")}`;
  return { hour, dateHourKey };
}

function createEmptyHourly() {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: formatHourLabel(hour),
    activityCount: 0,
    peakConcurrent: 0,
  }));
}

const persisted = {
  totalSessions: 0,
  knownClientIds: [],
  hourly: createEmptyHourly(),
  sermons: {}, // key -> { key, title, durationSeconds, totalListens, listenSessions, sumPercent, sumSeconds, maxPercentHeard, totalSecondsListened, totalDownloads, totalShares, lastActivityAt }
};

const knownClientSet = new Set();
const hourSeenClientSet = new Set(); // `${dateHourKey}|${clientId}` in-memory dedup
const activeArchive = new Map(); // socketId -> active sermon session
const recentDownloadKeys = new Map(); // `${ip}|${key}` -> ts (avoids range-probe double count)

let milestoneState = {
  lastAlerted: 0,
  lastAlertAt: { 5: 0, 10: 0 },
};

let _r2SyncTimer = null;
let _changeListener = null;

function setChangeListener(fn) {
  _changeListener = fn;
}

function notifyChanged() {
  try {
    _changeListener?.();
  } catch {}
}

function ensureSermonRecord(key, title = "", durationSeconds = 0) {
  if (!key) return null;
  let rec = persisted.sermons[key];
  if (!rec) {
    rec = {
      key,
      title: title || path.basename(key),
      durationSeconds: Number(durationSeconds) || 0,
      totalListens: 0,
      listenSessions: 0,
      sumPercent: 0,
      sumSeconds: 0,
      maxPercentHeard: 0,
      totalSecondsListened: 0,
      totalDownloads: 0,
      totalShares: 0,
      lastActivityAt: Date.now(),
    };
    persisted.sermons[key] = rec;
  } else {
    if (title && (!rec.title || rec.title === path.basename(key))) rec.title = title;
    if (durationSeconds > 0 && !rec.durationSeconds) rec.durationSeconds = Number(durationSeconds);
  }
  return rec;
}

function persistLocal() {
  try {
    const dir = path.dirname(ANALYTICS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    persisted.knownClientIds = Array.from(knownClientSet).slice(-MAX_KNOWN_CLIENT_IDS);
    fs.writeFileSync(ANALYTICS_FILE, JSON.stringify(persisted, null, 2));
  } catch (err) {
    console.warn("[analytics] Local save failed:", err.message);
  }
}

function scheduleSave() {
  persistLocal();
  if (process.env.DISABLE_ANALYTICS_R2_SYNC === "1") return;
  clearTimeout(_r2SyncTimer);
  _r2SyncTimer = setTimeout(() => {
    putJsonToR2(R2_ANALYTICS_KEY, persisted).catch((err) => {
      console.warn("[analytics] R2 sync failed:", err.message);
    });
  }, 2000);
}

function hydrateFromObject(data) {
  if (!data || typeof data !== "object") return;
  if (typeof data.totalSessions === "number") persisted.totalSessions = data.totalSessions;
  if (Array.isArray(data.knownClientIds)) {
    data.knownClientIds.slice(-MAX_KNOWN_CLIENT_IDS).forEach((id) => {
      if (id) knownClientSet.add(String(id));
    });
    persisted.knownClientIds = Array.from(knownClientSet);
  }
  if (Array.isArray(data.hourly) && data.hourly.length === 24) {
    persisted.hourly = data.hourly.map((h, idx) => ({
      hour: idx,
      label: formatHourLabel(idx),
      activityCount: Number(h?.activityCount) || 0,
      peakConcurrent: Number(h?.peakConcurrent) || 0,
    }));
  }
  if (data.sermons && typeof data.sermons === "object") {
    for (const [k, v] of Object.entries(data.sermons)) {
      if (!v) continue;
      persisted.sermons[k] = {
        key: k,
        title: v.title || path.basename(k),
        durationSeconds: Number(v.durationSeconds) || 0,
        totalListens: Number(v.totalListens) || 0,
        listenSessions: Number(v.listenSessions) || 0,
        sumPercent: Number(v.sumPercent) || 0,
        sumSeconds: Number(v.sumSeconds) || 0,
        maxPercentHeard: Number(v.maxPercentHeard) || 0,
        totalSecondsListened: Number(v.totalSecondsListened) || 0,
        totalDownloads: Number(v.totalDownloads) || 0,
        totalShares: Number(v.totalShares) || 0,
        lastActivityAt: Number(v.lastActivityAt) || 0,
      };
    }
  }
}

async function initAnalytics() {
  try {
    if (fs.existsSync(ANALYTICS_FILE)) {
      const localData = JSON.parse(fs.readFileSync(ANALYTICS_FILE, "utf-8"));
      hydrateFromObject(localData);
    }
  } catch (err) {
    console.warn("[analytics] Failed to load local file:", err.message);
  }

  if (process.env.DISABLE_ANALYTICS_R2_SYNC !== "1") {
    try {
      const r2Data = await getJsonFromR2(R2_ANALYTICS_KEY);
      if (r2Data) {
        hydrateFromObject(r2Data);
        persistLocal();
        console.log(`[analytics] Loaded R2 stats (${knownClientSet.size} unique listeners, ${Object.keys(persisted.sermons).length} sermons)`);
      }
    } catch (err) {
      console.warn("[analytics] R2 load skipped:", err.message);
    }
  }
}

function recordHourPresence(clientId, onlineNonHostCount = 0) {
  const { hour, dateHourKey } = getKampalaHourInfo();
  const bucket = persisted.hourly[hour];
  let changed = false;

  if (clientId) {
    const dedupKey = `${dateHourKey}|${clientId}`;
    if (!hourSeenClientSet.has(dedupKey)) {
      hourSeenClientSet.add(dedupKey);
      if (hourSeenClientSet.size > 20000) hourSeenClientSet.clear();
      bucket.activityCount += 1;
      changed = true;
    }
  }
  if (onlineNonHostCount > bucket.peakConcurrent) {
    bucket.peakConcurrent = onlineNonHostCount;
    changed = true;
  }
  return changed;
}

function recordListenerJoin({ clientId, isHost = false, onlineNonHostCount = 0 }) {
  if (isHost) return;
  persisted.totalSessions += 1;
  if (clientId) knownClientSet.add(String(clientId));
  recordHourPresence(clientId, onlineNonHostCount);
  scheduleSave();
}

function startArchiveListen({ socketId, key, title = "", duration = 0, name = "Listener", clientId = null }) {
  if (!socketId || !key) return;
  const prev = activeArchive.get(socketId);
  if (prev && prev.key !== key) {
    stopArchiveListen(socketId, false);
  }

  const dur = Math.max(0, Number(duration) || 0);
  const rec = ensureSermonRecord(key, title, dur);
  if (!prev || prev.key !== key) {
    rec.totalListens += 1;
  }
  rec.lastActivityAt = Date.now();
  recordHourPresence(clientId || socketId, 0);

  activeArchive.set(socketId, {
    socketId,
    key,
    title: rec.title,
    name: name || "Listener",
    clientId: clientId || socketId,
    currentTime: 0,
    duration: dur || rec.durationSeconds || 0,
    lastTime: 0,
    maxSeconds: 0,
    maxPercent: 0,
    percent: 0,
    sessionSeconds: 0,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  });

  scheduleSave();
  notifyChanged();
}

function updateArchiveProgress({ socketId, key, title = "", currentTime = 0, duration = 0, name = "Listener", clientId = null }) {
  if (!socketId || !key) return;
  let entry = activeArchive.get(socketId);
  if (!entry || entry.key !== key) {
    startArchiveListen({ socketId, key, title, duration, name, clientId });
    entry = activeArchive.get(socketId);
  }

  const cur = Math.max(0, Number(currentTime) || 0);
  const dur = Math.max(0, Number(duration) || entry.duration || 0);
  const rec = ensureSermonRecord(key, title, dur);
  if (dur > 0) {
    entry.duration = dur;
    if (!rec.durationSeconds) rec.durationSeconds = Math.round(dur);
  }

  const delta = cur - entry.lastTime;
  if (delta > 0 && delta <= 15) {
    rec.totalSecondsListened += delta;
    entry.sessionSeconds += delta;
  }
  entry.lastTime = cur;
  entry.currentTime = cur;
  entry.updatedAt = Date.now();

  const pct = entry.duration > 0 ? Math.min(100, Math.max(0, Math.round((cur / entry.duration) * 100))) : 0;
  entry.percent = pct;
  if (pct > entry.maxPercent) entry.maxPercent = pct;
  if (cur > entry.maxSeconds) entry.maxSeconds = cur;
  if (pct > rec.maxPercentHeard) rec.maxPercentHeard = pct;
  rec.lastActivityAt = Date.now();

  scheduleSave();
  notifyChanged();
}

function stopArchiveListen(socketId, shouldNotify = true) {
  const entry = activeArchive.get(socketId);
  if (!entry) return;
  activeArchive.delete(socketId);

  const rec = ensureSermonRecord(entry.key, entry.title, entry.duration);
  if (rec) {
    rec.listenSessions += 1;
    rec.sumPercent += entry.maxPercent;
    rec.sumSeconds += Math.max(entry.sessionSeconds, entry.maxSeconds);
    rec.lastActivityAt = Date.now();
  }
  scheduleSave();
  if (shouldNotify) notifyChanged();
}

function recordDownload(key, title = "", ip = "") {
  if (!key) return;
  const dedup = `${ip || "anon"}|${key}`;
  const prevTs = recentDownloadKeys.get(dedup) || 0;
  const now = Date.now();
  if (now - prevTs < 3000) return;
  recentDownloadKeys.set(dedup, now);
  if (recentDownloadKeys.size > 500) recentDownloadKeys.clear();

  const rec = ensureSermonRecord(key, title);
  rec.totalDownloads += 1;
  rec.lastActivityAt = now;
  scheduleSave();
  notifyChanged();
}

function recordShare(key, title = "") {
  if (!key) return;
  const rec = ensureSermonRecord(key, title);
  rec.totalShares += 1;
  rec.lastActivityAt = Date.now();
  scheduleSave();
  notifyChanged();
}

function evaluateAudienceMilestone({ onlineListeners = [], isLive = false }) {
  const count = onlineListeners.length;
  const now = Date.now();

  if (count <= 3) {
    milestoneState.lastAlerted = 0;
    return null;
  }
  if (count <= 7 && milestoneState.lastAlerted >= 10) {
    milestoneState.lastAlerted = 5;
  }

  if (isLive) return null;

  if (count >= 10) {
    const expired = now - (milestoneState.lastAlertAt[10] || 0) >= MILESTONE_COOLDOWN_MS;
    if (milestoneState.lastAlerted < 10 || expired) {
      milestoneState.lastAlerted = 10;
      milestoneState.lastAlertAt[10] = now;
      return {
        milestone: 10,
        count,
        message: `${count} people are online in the app — great crowd to Go Live now!`,
      };
    }
  } else if (count >= 5) {
    const expired = now - (milestoneState.lastAlertAt[5] || 0) >= MILESTONE_COOLDOWN_MS;
    if (milestoneState.lastAlerted < 5 || expired) {
      milestoneState.lastAlerted = 5;
      milestoneState.lastAlertAt[5] = now;
      return {
        milestone: 5,
        count,
        message: `${count} people are online in the app — tap to Go Live!`,
      };
    }
  }
  return null;
}

function getSnapshot({ sermonsList = [], onlineListeners = [], isLive = false } = {}) {
  const activeByKey = new Map();
  for (const entry of activeArchive.values()) {
    if (!activeByKey.has(entry.key)) activeByKey.set(entry.key, []);
    activeByKey.get(entry.key).push({
      name: entry.name,
      currentTime: Math.round(entry.currentTime),
      duration: Math.round(entry.duration),
      percent: entry.percent,
    });
  }

  const mergedKeys = new Set(Object.keys(persisted.sermons));
  const catalogByKey = new Map();
  sermonsList.forEach((s) => {
    if (s?.key) {
      mergedKeys.add(s.key);
      catalogByKey.set(s.key, s);
    }
  });

  const sermons = Array.from(mergedKeys).map((key) => {
    const cat = catalogByKey.get(key);
    const rec = persisted.sermons[key] || {
      key,
      title: cat?.title || path.basename(key),
      durationSeconds: 0,
      totalListens: 0,
      listenSessions: 0,
      sumPercent: 0,
      sumSeconds: 0,
      maxPercentHeard: 0,
      totalSecondsListened: 0,
      totalDownloads: 0,
      totalShares: 0,
      lastActivityAt: 0,
    };
    const activeListeners = activeByKey.get(key) || [];
    const totalCompletedAndActive = rec.listenSessions + activeListeners.length;
    const activePercentSum = activeListeners.reduce((acc, a) => acc + (a.percent || 0), 0);
    const activeSecondsSum = activeListeners.reduce((acc, a) => acc + (a.currentTime || 0), 0);
    const avgPercentHeard = totalCompletedAndActive > 0
      ? Math.min(100, Math.round((rec.sumPercent + activePercentSum) / totalCompletedAndActive))
      : 0;
    const avgSecondsHeard = totalCompletedAndActive > 0
      ? Math.round((rec.sumSeconds + activeSecondsSum) / totalCompletedAndActive)
      : 0;

    return {
      key,
      title: cat?.title || rec.title || path.basename(key),
      duration: cat?.duration || "",
      uploadedAt: cat?.uploadedAt || cat?.lastModified || null,
      activeNow: activeListeners.length,
      activeListeners,
      totalListens: rec.totalListens,
      avgPercentHeard,
      maxPercentHeard: Math.max(rec.maxPercentHeard, ...activeListeners.map((a) => a.percent || 0), 0),
      avgSecondsHeard,
      totalSecondsListened: Math.round(rec.totalSecondsListened),
      totalDownloads: rec.totalDownloads,
      totalShares: rec.totalShares,
      lastActivityAt: rec.lastActivityAt,
    };
  });

  // Sort active sermons first, then newest/most active
  sermons.sort((a, b) => {
    if (b.activeNow !== a.activeNow) return b.activeNow - a.activeNow;
    const ta = a.uploadedAt ? new Date(a.uploadedAt).getTime() : a.lastActivityAt || 0;
    const tb = b.uploadedAt ? new Date(b.uploadedAt).getTime() : b.lastActivityAt || 0;
    return tb - ta;
  });

  const sortedPeakHours = [...persisted.hourly]
    .filter((h) => h.activityCount > 0 || h.peakConcurrent > 0)
    .sort((a, b) => {
      if (b.peakConcurrent !== a.peakConcurrent) return b.peakConcurrent - a.peakConcurrent;
      return b.activityCount - a.activityCount;
    })
    .slice(0, 3);

  const onlineCount = onlineListeners.length;
  return {
    isLive,
    onlineCount,
    onlineNames: onlineListeners.map((l) => l.name),
    totalUniqueListeners: knownClientSet.size,
    totalSessions: persisted.totalSessions,
    activeArchiveCount: activeArchive.size,
    hourly: persisted.hourly,
    topPeakHours: sortedPeakHours,
    sermons,
  };
}

module.exports = {
  initAnalytics,
  setChangeListener,
  recordListenerJoin,
  startArchiveListen,
  updateArchiveProgress,
  stopArchiveListen,
  recordDownload,
  recordShare,
  evaluateAudienceMilestone,
  getSnapshot,
};
