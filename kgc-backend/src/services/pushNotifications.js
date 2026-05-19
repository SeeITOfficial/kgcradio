// src/services/pushNotifications.js
// Web Push notification service using VAPID
const webpush = require('web-push');

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL = process.env.VAPID_EMAIL || 'mailto:admin@gospelmentors.org';

webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

// In-memory subscription store (survives restarts via periodic save)
// For production scale you'd use a DB, but this is fine for a church
const subscriptions = new Map(); // endpoint → subscription object

function saveSubscription(subscription) {
  subscriptions.set(subscription.endpoint, subscription);
  console.log(`[push] Subscription saved — total: ${subscriptions.size}`);
}

function removeSubscription(endpoint) {
  subscriptions.delete(endpoint);
  console.log(`[push] Subscription removed — total: ${subscriptions.size}`);
}

async function sendNotificationToAll(payload) {
  if (subscriptions.size === 0) {
    console.log('[push] No subscribers to notify');
    return;
  }

  console.log(`[push] Sending to ${subscriptions.size} subscribers...`);
  const dead = [];

  await Promise.allSettled(
    [...subscriptions.values()].map(async (sub) => {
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
  console.log(`[push] Done — ${dead.length} stale subscriptions removed`);
}

module.exports = { saveSubscription, removeSubscription, sendNotificationToAll, subscriptions };