# WebSocket Architecture – MSM

This document explains how the MSM application maintains a
bidirectional session using WebSockets.  The implementation uses the
**Socket.IO** protocol (not raw WebSockets) via the
[Flask-SocketIO](https://flask-socketio.readthedocs.io/) library on the
server and the official
[socket.io-client](https://socket.io/docs/v4/client-api/) library on the
browser.

---

## 1. WebSocket Server Implementation

| Item | Value |
|------|-------|
| Library | `flask-socketio` 5.x |
| Async back-end | `threading` (Python standard library) |
| Transport | WebSocket (falls back to HTTP long-polling) |
| Socket.IO namespace | `/` (default) |
| Socket.IO endpoint | `http://localhost:5000/socket.io/` |
| Relevant source files | `service/app.py`, `service/routes/ws_handlers.py`, `service/routes/bill_scanner.py` |

`SocketIO` is initialised once in **`service/app.py`** and shared with
every blueprint through `init_routes(app, socketio)`:

```python
# service/app.py
from flask_socketio import SocketIO

socketio = SocketIO(
    app,
    cors_allowed_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    async_mode='threading',
    manage_session=False,   # reuse Flask's signed session cookie
)
```

`manage_session=False` instructs Flask-SocketIO to leave session
management to Flask itself, so the same signed session cookie that
authenticates REST requests is also present in the WebSocket handshake.

---

## 2. Connection Lifecycle

### 2.1 Handshake & Connection Establishment

1. The browser calls `io('http://localhost:5000', { withCredentials: true })`.
2. Socket.IO performs an HTTP upgrade (`GET /socket.io/?EIO=4&transport=websocket …`).
   Because `withCredentials: true` is set, the browser sends the session
   cookie in this request.
3. Flask-SocketIO fires the `connect` handler in
   **`service/routes/ws_handlers.py`**.

### 2.2 Session / Connection Identification

Each connected client is assigned a unique *session ID* (`sid`) by the
Socket.IO engine.  This is a random string such as
`"abc123…"` and is used:

- as the default *room* for the client (private channel),
- as a key in log messages for tracing.

The server sends the `sid` back to the client immediately after
authentication succeeds via the `connected` event.

### 2.3 Authentication

Authentication re-uses Flask's signed session cookie.  Inside the
`connect` handler the standard Flask `session` object is available:

```python
# service/routes/ws_handlers.py
@socketio.on("connect")
def handle_connect():
    if "user" not in session:
        return False   # reject – Socket.IO treats False as a refused connection
    emit("connected", {"sid": request.sid})
```

If the cookie is absent or expired the connection is refused at the
transport level before any application data is exchanged.

### 2.4 Teardown

The `disconnect` event fires when:
- the client calls `socket.disconnect()` explicitly,
- the browser tab is closed,
- the TCP connection drops, or
- a transport error occurs.

Flask-SocketIO removes the client from every room it had joined
automatically; no manual cleanup is required.

```python
@socketio.on("disconnect")
def handle_disconnect():
    logger.info("WebSocket disconnected: sid=%s", request.sid)
```

---

## 3. Message Formats

All messages are JSON objects (serialised automatically by
Flask-SocketIO / socket.io-client).

### Client → Server

| Event | Payload | Purpose |
|-------|---------|---------|
| `ping` | `{ "timestamp": <ms> }` | Health check / latency probe |
| `subscribe_processing` | `{ "request_id": "<str>" }` | Join the progress room for an ongoing AI job |
| `unsubscribe_processing` | `{ "request_id": "<str>" }` | Leave the progress room when done |

### Server → Client

| Event | Payload | Purpose |
|-------|---------|---------|
| `connected` | `{ "sid": "<str>" }` | Sent immediately after successful handshake |
| `pong` | _mirrors ping payload_ | Health check reply |
| `subscribed` | `{ "request_id": "<str>", "room": "<str>" }` | Confirms room join |
| `processing_progress` | `{ "request_id": "<str>", "stage": "<str>", "message": "<str>", "percent": 0–100 }` | Real-time progress update |
| `processing_complete` | `{ "request_id": "<str>", "result": <any> }` | Final result of the async job |
| `processing_error` | `{ "request_id": "<str>", "error": "<str>" }` | Error during processing |

---

## 4. Bidirectional Data Flow – Bill-Scanning Feature

The bill-scanning workflow is the primary consumer of the WebSocket
channel.  The HTTP transport still handles the file upload (WebSocket is
not suited for binary payloads of this kind), while the WebSocket carries
the progress stream back to the browser.

### 4.1 Room-based fan-out

The server uses *rooms* to target events at a single client:

```
room name:  "processing:<request_id>"
```

The client subscribes to the room before sending the file, so no event
is missed.

### 4.2 Emitting progress from inside an HTTP route

`socketio.emit` is callable from any thread (including a Werkzeug
request handler thread) when `async_mode='threading'` is active:

```python
# service/routes/bill_scanner.py
def _emit_progress(request_id, stage, message, percent):
    if _socketio is None:
        return
    room = f"processing:{request_id}"
    _socketio.emit(
        "processing_progress",
        {"request_id": request_id, "stage": stage, "message": message, "percent": percent},
        room=room,
    )
```

This is called at four points inside `upload_bill()`:

| Call | `stage` | `percent` |
|------|---------|-----------|
| File received | `uploading` | 10 |
| OCR started | `extracting` | 30 |
| Saving to DB | `saving` | 80 |
| Finished | `complete` | 100 |

### 4.3 Frontend subscription

The React hook **`Frontend/src/hooks/useSocket.js`** owns the socket
lifetime and exposes `subscribeProcessing` / `unsubscribeProcessing`:

```js
const { subscribeProcessing, unsubscribeProcessing } = useSocket();

// Before the HTTP upload:
subscribeProcessing(requestId, {
    onProgress: ({ stage, message, percent }) => setProcessingStatus({ stage, message, percent }),
    onComplete: () => unsubscribeProcessing(requestId),
    onError:    ({ error }) => { unsubscribeProcessing(requestId); },
});

// Include the same requestId in the FormData so the server can
// route progress events to the right room:
formData.append('request_id', requestId);
```

The `BillScanner` component (`Frontend/src/components/popup/BillScanner/index.jsx`)
renders the live `processingStatus.message` and a progress bar that
fills to `processingStatus.percent` as WebSocket events arrive.

---

## 5. Concurrency Model

| Layer | Mechanism |
|-------|-----------|
| Server async mode | **threading** – Python standard-library threads (one thread per socket) |
| Socket.IO threading | Flask-SocketIO manages a thread pool; `socketio.emit` is thread-safe |
| HTTP routes | Run as ordinary Flask request-handler threads; `socketio.emit` is safe |
| Frontend | Browser native WebSocket API wrapped by socket.io-client |

Because `async_mode='threading'` is configured, Flask-SocketIO uses Python's
standard `threading` module.  Each WebSocket connection is served by a
background thread managed by the Socket.IO engine, while HTTP requests are
handled by Flask's own threaded development server (`threaded=True`).
The SocketIO instance is thread-safe so `socketio.emit` can be called from
any HTTP request handler thread without explicit locking.

### Backpressure & Buffering

- **Server side**: Python's threading model provides implicit backpressure.
  If a client is too slow to consume events the TCP send buffer fills and
  the request thread blocks until space is available.
- **Client side**: socket.io-client maintains an internal send queue.
  Calls to `socket.emit` while the connection is temporarily down are
  queued and retried once reconnected (`reconnection: true`).

### Error Handling

| Scenario | Handling |
|----------|----------|
| Unauthenticated connection | `connect` handler returns `False`; socket is rejected |
| Unexpected exception in HTTP route | `processing_error` event emitted; Flask 500 handler returns JSON error |
| Client disconnects mid-transfer | `disconnect` handler logs; room is cleaned up automatically |
| Connection lost (network) | socket.io-client retries up to 5 times with exponential back-off (1 s → 10 s cap) |
| `request_id` missing | `subscribe_processing` emits `error` event; no room is joined |

---

## 6. Sequence Diagram

```mermaid
sequenceDiagram
    participant B as Browser (React)
    participant S as Flask-SocketIO Server
    participant DB as MongoDB

    %% ── WebSocket handshake ──────────────────────────────────────────────
    B->>S: HTTP GET /socket.io/?transport=websocket (+ session cookie)
    S-->>B: 101 Switching Protocols
    S-->>B: event: connected  { sid }

    %% ── Subscribe to progress room ───────────────────────────────────────
    B->>S: emit: subscribe_processing  { request_id }
    S-->>B: emit: subscribed  { request_id, room }

    %% ── File upload (HTTP) with WebSocket progress ───────────────────────
    B->>S: HTTP POST /bill-scanner/upload  (multipart: bill + request_id)
    S-->>B: emit: processing_progress  { stage: "uploading",  percent: 10 }
    Note over S: Uploads image to Cloudinary
    S-->>B: emit: processing_progress  { stage: "extracting", percent: 30 }
    Note over S: Calls Together AI OCR (parallel workers)
    S-->>B: emit: processing_progress  { stage: "saving",     percent: 80 }
    S->>DB: insert bill + products
    DB-->>S: ACK
    S-->>B: emit: processing_progress  { stage: "complete",   percent: 100 }
    S-->>B: emit: processing_complete  { request_id, result }
    S-->>B: HTTP 200  { success: true, results: [...] }

    %% ── Cleanup ──────────────────────────────────────────────────────────
    B->>S: emit: unsubscribe_processing  { request_id }
    Note over B: Progress bar hides; bill list rendered

    %% ── Teardown ─────────────────────────────────────────────────────────
    B->>S: emit: disconnect  (on component unmount)
    Note over S: Client removed from all rooms
```

---

## 7. Files & Functions Reference

| File | Symbol | Role |
|------|--------|------|
| `service/app.py` | `socketio` (module-level) | SocketIO instance; `socketio.run()` starts the server |
| `service/routes/ws_handlers.py` | `register_ws_handlers(socketio)` | Registers `connect`, `disconnect`, `ping`, `subscribe_processing`, `unsubscribe_processing` handlers |
| `service/routes/bill_scanner.py` | `_emit_progress(request_id, …)` | Emits `processing_progress` events into the appropriate room |
| `service/routes/bill_scanner.py` | `upload_bill()` | HTTP POST handler; calls `_emit_progress` at each processing stage and emits `processing_complete` / `processing_error` |
| `service/routes/__init__.py` | `init_routes(app, socketio)` | Wires blueprints and calls `register_ws_handlers` |
| `Frontend/src/hooks/useSocket.js` | `useSocket()` | React hook; owns socket lifetime, exposes `subscribeProcessing` / `unsubscribeProcessing` |
| `Frontend/src/components/popup/BillScanner/index.jsx` | `processImage()` | Generates `request_id`, subscribes to progress room, POSTs file, renders live progress bar |
