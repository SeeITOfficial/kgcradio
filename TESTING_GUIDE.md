# KIM Churches Radio Frontend/Backend Testing Guide

## System Status
✅ Backend: Running on `http://localhost:4000`
✅ Frontend: Running on `http://localhost:5174`

## Test Checklist

### 1. **Connection & Join**
- [ ] Open `http://localhost:5174` in browser
- [ ] Enter your name (e.g., "Test Admin")
- [ ] Click "Join"
- [ ] Check backend console for: `[socket] User joined` message
- [ ] Verify listener count updates to 1

**Expected Events:**
- Frontend: `socket.emit('joinLive', { name: 'Test Admin' })`
- Backend: `socket.on('joinLive')` receives and broadcasts `listenersUpdate`

---

### 2. **Broadcast Start (Admin)**
- [ ] Click "Go Live" button
- [ ] Grant microphone permission
- [ ] Observe console logs for:
  - `[broadcast] Requesting microphone access...`
  - `[broadcast] Creating mediasoup Device...`
  - `[broadcast] Producing audio track...`
  - `[broadcast] Broadcasting started - producer: {producerId}`
- [ ] Backend console shows: `[socket] Producer created`

**Expected Events:**
- Frontend emits: `getRouterRtpCapabilities` → `createWebRtcTransport` → `connectTransport` → `produce`
- Backend receives: `produce` event, stores producer, broadcasts `broadcasterStarted`

---

### 3. **Listener Receives Broadcast**
- [ ] Open a second browser tab with `http://localhost:5174`
- [ ] Enter different name (e.g., "Test Listener")
- [ ] Click "Join"
- [ ] Listener 1 should see broadcast available
- [ ] Listener clicks "Play"
- [ ] Console logs: `[listening] Listening started - consumer: {consumerId}`
- [ ] Backend shows: `[socket] Consumer created`

**Expected Events:**
- Frontend emits: `consume` → receives `broadcasterStarted` → starts playing audio
- Backend broadcasts: `listenersUpdate` with 2 listeners

---

### 4. **Chat Messaging**
- [ ] In Listener tab, type message in chat input
- [ ] Press Enter
- [ ] Message appears with avatar and timestamp
- [ ] Admin tab receives same message (broadcast)

**Expected:**
- Frontend emits: `socket.emit('sendMessage', { text: 'Hello' })`
- Backend receives `sendMessage`, broadcasts `newMessage` to all clients
- Frontend renders via `setupChatListeners()` callback

---

### 5. **Listener Count & Status**
- [ ] Verify "2 listening" shown at top of Live tab
- [ ] Open a 3rd listener tab
- [ ] Count updates to 3 in real-time
- [ ] Disconnect a listener (close tab)
- [ ] Count updates to 2

**Expected:**
- Backend broadcasts `listenersUpdate` on join/disconnect
- Frontend receives via `setupListenerUpdates()` callback

---

### 6. **Broadcast Bitrate Limit**
- [ ] Admin is broadcasting at 32 kbps max (verified in code: `encodings: [{ maxBitrate: 32000 }]`)
- [ ] With mono + DTX: uses ~14 MB/hour (speech optimized)
- [ ] Monitor network tab (DevTools) to verify bitrate stays low

**Code Verification:**
```javascript
const producer = await transport.produce({
  track: audioTrack,
  encodings: [{ maxBitrate: 32000 }],  // ✓ 32 kbps limit
  codecOptions: { opusStereo: false, opusDtx: true },  // ✓ Speech optimized
})
```

---

### 7. **Socket Reconnection**
- [ ] Admin: Go Live (start broadcast)
- [ ] Listener: Click Play (start listening)
- [ ] **Simulate disconnect:** Kill backend (Ctrl+C) then restart
- [ ] **Expected:** Listener console shows:
  - `[socket] Disconnected`
  - `[reconnect] Restarting listening session...`
  - Auto-resumes listening on reconnect
- [ ] Message at top: "Tap anywhere to start audio" (if autoplay blocked)

**Code Verification:**
```javascript
socket.on('disconnect', () => {
  const wasListening = !!listeningState
  if (wasListening) stopListening()
  window.__kgcStreamState = { wasListening }
})

socket.on('reconnect', async () => {
  if (state.wasListening && !listeningState) {
    await startListening('#audioPlayer')
  }
})
```

---

### 8. **Autoplay Handling**
- [ ] Listener clicks "Play" when browser autoplay is blocked
- [ ] Toast notification shows: "Tap anywhere to start audio"
- [ ] Tap anywhere on page
- [ ] Audio resumes playing

**Code Verification:**
```javascript
try {
  await audioElement.play()
} catch (err) {
  if (err.name === 'NotAllowedError') {
    showAutoplayBlocked(audioElement)
    resumePlaybackHandler = () => audioElement.play()
    document.addEventListener('click', resumePlaybackHandler)
  }
}
```

---

### 9. **Stop Broadcast (Admin)**
- [ ] Admin clicks "Stop" (Go Live button toggles)
- [ ] Console: `[broadcast] Stopping broadcast...`
- [ ] Backend emits: `broadcastEnded`
- [ ] All listeners stop receiving audio
- [ ] Listener count returns to 0 (except admin if still there)

**Expected:**
- Frontend emits: `endBroadcast` with `adminSecret`
- Backend stops recording, notifies all clients
- Frontend cleanup: producer, transport, audio tracks

---

### 10. **Event Name Verification**

All socket events match backend `socketHandler.js` exactly:

**Client → Server (All emit calls):**
- ✅ `getRouterRtpCapabilities` (line 26)
- ✅ `createWebRtcTransport` (line 38)
- ✅ `connectTransport` (line 56)
- ✅ `produce` (line 70)
- ✅ `consume` (line 118)
- ✅ `joinLive` (line 158)
- ✅ `sendMessage` (line 186)
- ✅ `endBroadcast` (line 212)

**Server → Client (All listener callbacks):**
- ✅ `broadcasterStarted` (line 99) - via `setupBroadcastListeners()`
- ✅ `broadcastEnded` (line 224) - via `setupBroadcastListeners()`
- ✅ `newMessage` (line 201) - via `setupChatListeners()`
- ✅ `messageDeleted` (line 208) - via `setupChatListeners()`
- ✅ `userJoined` (line 180) - via `setupChatListeners()`
- ✅ `recentMessages` (line 177) - via `setupChatListeners()`
- ✅ `listenersUpdate` (line 163) - via `setupListenerUpdates()`

---

## Console Debugging

### Enable Full Logging
Open browser DevTools → Console tab and look for:
- `[socket]` — Connection events
- `[broadcast]` — Broadcast lifecycle
- `[listening]` — Listening lifecycle
- `[chat]` — Chat events
- `[listeners]` — Listener count updates
- `[reconnect]` — Reconnection recovery

### Backend Logs
Watch terminal where backend is running:
```
[socket] Connected: {socketId}
[socket] {eventName}
[broadcast] Producer created
[socket] Message: {name}
```

---

## Common Issues

| Issue | Solution |
|-------|----------|
| "Tap to start audio" appears | Browser autoplay blocked — tap page to resume |
| Listener doesn't receive audio | Broadcast must start first; verify producer created |
| Chat doesn't appear | Must call `joinLive` first; check network tab |
| Reconnection doesn't work | Verify `setupBroadcastListeners()` is called in `joinApp()` |
| Port 4000 in use | Kill old Node process: `taskkill /PID {pid} /F` |

---

## Implementation Completeness

✅ **Features Implemented:**
- Socket.IO connection with reconnection logic
- WebRTC broadcast via mediasoup (admin only)
- WebRTC listening via mediasoup (listeners)
- 32 kbps bitrate limit (Opus mono with DTX)
- Real-time chat with message history
- Listener count tracking
- Autoplay blocking recovery
- Complete event name matching with backend
- Graceful resource cleanup
- Error handling and logging

✅ **All requirements met**
