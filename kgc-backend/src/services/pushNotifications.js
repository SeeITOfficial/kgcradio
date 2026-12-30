// src/services/pushNotifications.js
// Web Push notification service using VAPID
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL = process.env.VAPID_EMAIL || 'mailto:admin@gospelmentors.org';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const SUBS_FILE = path.join(__dirname, '../../data/push-subscriptions.json');
const subscriptions = new Map(); // endpoint → { endpoint, keys, expirationTime, role }

function loadSubscriptions() {
  try {
    if (!fs.existsSync(SUBS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf-8'));
    if (Array.isArray(raw)) {
      raw.forEach((sub) => {
        if (sub?.endpoint) {
          subscriptions.set(sub.endpoint, { ...sub, role: sub.role === 'admin' ? 'admin' : 'listener' });
        }
      });
      console.log(`[push] Loaded ${subscriptions.size} subscriptions from disk`);
    }
  } catch (err) {
    console.warn('[push] Failed to load subscriptions:', err.message);
  }
}

function persistSubscriptions() {
  try {
    const dir = path.dirname(SUBS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SUBS_FILE, JSON.stringify([...subscriptions.values()], null, 2));
  } catch (err) {
    console.warn('[push] Failed to persist subscriptions:', err.message);
  }
}

loadSubscriptions();

function saveSubscription(subscription, role = 'listener') {
  const existing = subscriptions.get(subscription.endpoint);
  const resolvedRole = role === 'admin' || existing?.role === 'admin' ? 'admin' : 'listener';
  const cleanSub = {
    endpoint: subscription.endpoint,
    expirationTime: subscription.expirationTime ?? null,
    keys: subscription.keys,
    role: resolvedRole,
  };
  subscriptions.set(subscription.endpoint, cleanSub);
  persistSubscriptions();
  console.log(`[push] Subscription saved (${resolvedRole}) — total: ${subscriptions.size}`);
}

function removeSubscription(endpoint) {
  subscriptions.delete(endpoint);
  persistSubscriptions();
  console.log(`[push] Subscription removed — total: ${subscriptions.size}`);
}

async function sendToTargets(targets, payload, label = 'all') {
  if (!targets || targets.length === 0) {
    console.log(`[push] No ${label} subscribers to notify`);
    return;
  }

  console.log(`[push] Sending to ${targets.length} ${label} subscribers...`);
  const dead = [];

  await Promise.allSettled(
    targets.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), {
          urgency: 'high',
          TTL: 300,
        });
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          dead.push(sub.endpoint);
        } else {
          console.error('[push] Send error:', err.message);
        }
      }
    })
  );

  dead.forEach(removeSubscription);
  console.log(`[push] Done (${label}) — ${dead.length} stale subscriptions removed`);
}

async function sendNotificationToAll(payload) {
  return sendToTargets([...subscriptions.values()], payload, 'all');
}

async function sendNotificationToAdmins(payload) {
  const admins = [...subscriptions.values()].filter((s) => s.role === 'admin');
  return sendToTargets(admins, payload, 'admin');
}

module.exports = {
  saveSubscription,
  removeSubscription,
  sendNotificationToAll,
  sendNotificationToAdmins,
  subscriptions,
};