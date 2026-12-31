const CACHE_NAME = 'kgc-v1'

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  )
})

const SHARE_DB_NAME = 'kgc-share-db'
const SHARE_STORE_NAME = 'pendingShares'

function savePendingShare(record) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME)
      }
    }
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite')
      tx.objectStore(SHARE_STORE_NAME).put(record, 'latest')
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
    req.onerror = () => reject(req.error)
  })
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith((async () => {
      try {
        const formData = await event.request.formData()
        const file = formData.get('audio') || formData.get('file')
        const title = String(formData.get('title') || '').trim()
        const text = String(formData.get('text') || '').trim()
        if (file && typeof file.arrayBuffer === 'function') {
          const buffer = await file.arrayBuffer()
          await savePendingShare({
            buffer,
            name: file.name || 'whatsapp-audio.opus',
            type: file.type || 'audio/ogg',
            title,
            text,
            receivedAt: Date.now(),
          })
        }
      } catch (err) {
        console.warn('[sw] Share target error:', err)
      }
      return Response.redirect('/?shared=1', 303)
    })())
    return
  }
  return
})

// ─── Push notification received ───────────────────────────────────────────────
self.addEventListener('push', (event) => {
  let data = { title: 'KIM Churches Radio', body: 'New update', url: '/' }
  try { data = event.data.json() } catch {}

  const options = {
    body: data.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: 'kgc-live',
    renotify: true,
    requireInteraction: data.countdown === 0,
    data: { url: data.url },
    actions: [
      { action: 'open', title: 'Join Live' },
      { action: 'dismiss', title: 'Dismiss' }
    ]
  }

  event.waitUntil(self.registration.showNotification(data.title, options))
})

// ─── Notification click ───────────────────────────────────────────────────────
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  if (event.action === 'dismiss') return
  const url = event.notification.data?.url || '/'
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) return client.focus()
      }
      if (clients.openWindow) return clients.openWindow(url)
    })
  )
})