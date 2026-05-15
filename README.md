# KIM Churches Radio Backend

Kingdom Intergenerational Mentors Churches — Live Radio Backend

## Stack
- **Fastify** — HTTP server (faster than Express)
- **Socket.IO** — WebRTC signaling + live chat
- **mediasoup** — SFU (Selective Forwarding Unit) for audio broadcast
- **FFmpeg** — recording + compression to Opus
- **Cloudflare R2** — sermon storage (S3-compatible, near-free)

## What each file does

```
src/
  index.js                  ← Entry point, boots everything
  config/
    mediasoup.js            ← Codec + transport config (tuned for speech)
  services/
    mediasoupManager.js     ← Worker/router lifecycle
    broadcastState.js       ← In-memory session state (listeners, messages)
    socketHandler.js        ← All Socket.IO events (WebRTC signaling + chat)
    recorder.js             ← FFmpeg recording pipeline
    storage.js              ← Cloudflare R2 upload/list/delete
  routes/
    sermons.js              ← REST API for archive
```

## Setup

### 1. Install dependencies
```bash
npm install
```

mediasoup requires build tools:
```bash
# Ubuntu/Debian
sudo apt-get install -y python3 build-essential
```

### 2. Configure environment
```bash
cp .env.example .env
# Edit .env — fill in your Cloudflare R2 credentials and server IP
```

### 3. Install FFmpeg
```bash
sudo apt-get install -y ffmpeg
```

### 4. Run
```bash
# Development
npm run dev

# Production
npm start
```

## Cloudflare R2 Setup

1. Go to Cloudflare dashboard → R2
2. Create a bucket named `kgc-sermons`
3. Create an API token (R2 Read & Write)
4. Enable public access on the bucket (for direct audio streaming)
5. Copy Account ID, Access Key, Secret Key into `.env`

## Production Deployment (Hetzner CX22 — ~$4/month)

```bash
# On your server
git clone https://github.com/yourname/kgc-backend
cd kgc-backend
npm install --production

# Install PM2 for process management
npm install -g pm2
pm2 start src/index.js --name kgc-radio
pm2 startup
pm2 save
```

### Firewall (open mediasoup RTP ports)
```bash
sudo ufw allow 4000/tcp        # HTTP + WebSocket
sudo ufw allow 40000:49999/udp # mediasoup RTP
sudo ufw allow 40000:49999/tcp # mediasoup TCP fallback
```

### Nginx reverse proxy (put this behind SSL)
```nginx
server {
    listen 443 ssl;
    server_name api.yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/api.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://localhost:4000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 86400;   # Long timeout for WebSocket
    }
}
```

## Socket.IO Events Reference

### Client → Server
| Event | Payload | Description |
|-------|---------|-------------|
| `getRouterRtpCapabilities` | — | Get server codec capabilities |
| `createWebRtcTransport` | `{ direction }` | Create ICE/DTLS transport |
| `connectTransport` | `{ direction, dtlsParameters }` | Complete DTLS handshake |
| `produce` | `{ kind, rtpParameters, adminSecret }` | Start broadcasting |
| `consume` | `{ rtpCapabilities }` | Start receiving audio |
| `joinLive` | `{ name }` | Join as named listener |
| `sendMessage` | `{ text }` | Send chat message |
| `deleteMessage` | `{ msgId, adminSecret }` | Admin: delete message |
| `endBroadcast` | `{ adminSecret, sermonTitle }` | Admin: stop broadcast |
| `getStatus` | — | Get current broadcast status |

### Server → Client
| Event | Payload | Description |
|-------|---------|-------------|
| `broadcasterStarted` | `{ producerId }` | A broadcast began |
| `broadcastEnded` | `{ sessionId?, reason? }` | Broadcast ended |
| `broadcastStatus` | `{ isLive, listenerCount, ... }` | Status update |
| `listenersUpdate` | `{ count, listeners }` | Listener list changed |
| `userJoined` | `{ name }` | Someone joined |
| `newMessage` | `{ id, name, text, timestamp }` | New chat message |
| `messageDeleted` | `{ msgId }` | Admin deleted a message |
| `recentMessages` | `[...messages]` | History on join |

## REST API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/sermons` | List all sermons |
| GET | `/api/sermons/:key/download` | Get download URL |
| DELETE | `/api/sermons/:key` | Delete sermon (admin) |
| PATCH | `/api/sermons/:key` | Rename sermon (admin) |
| GET | `/api/status` | Current broadcast status |
| GET | `/api/health` | Server health check |

Admin routes require `x-admin-secret` header.

## Audio specs
- Codec: Opus
- Bitrate: 32kbps VBR
- Channels: 1 (mono)
- Sample rate: 48kHz
- Storage: ~14MB/hour
- 1 year of 2 messages/day = ~10GB (within R2 free tier)
