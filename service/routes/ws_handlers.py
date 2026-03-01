"""
WebSocket event handlers for MSM using Flask-SocketIO.

Connection lifecycle
--------------------
- On ``connect``  : Flask session is checked for an authenticated user.
  Unauthenticated connections are rejected (returns False).
  Authenticated clients receive a ``connected`` event carrying their
  Socket.IO session id (``sid``).
- On ``disconnect``: cleanup is logged; no explicit teardown is needed
  because Socket.IO manages its own room/namespace state.

Bidirectional message flow
--------------------------
Client  →  Server   (via ``emit`` from browser)
  • ``ping``  { timestamp }        → ``pong``  { timestamp }
  • ``subscribe_processing`` { request_id }  (join tracking room)

Server  →  Client   (emitted from HTTP routes via ``socketio.emit``)
  • ``connected``          { sid }
  • ``pong``               { timestamp }
  • ``processing_progress``  { request_id, stage, message, percent }
  • ``processing_complete``  { request_id, result }
  • ``processing_error``     { request_id, error }
"""

import logging
from flask import request, session
from flask_socketio import emit, join_room, leave_room

logger = logging.getLogger(__name__)

# ── room name convention ──────────────────────────────────────────────────────
PROCESSING_ROOM = "processing:{request_id}"


def register_ws_handlers(socketio):
    """Attach all Socket.IO event handlers to *socketio*."""

    # ── lifecycle ─────────────────────────────────────────────────────────────

    @socketio.on("connect")
    def handle_connect():
        """Authenticate the incoming WebSocket connection.

        Flask-SocketIO calls this handler when a client completes the
        Socket.IO handshake.  The handler has access to the same Flask
        request context (including the signed session cookie) as any
        ordinary HTTP view.

        Returns:
            False  if the client is not authenticated (connection refused).
            None   (implicitly) on success; a ``connected`` event is sent
                   back to inform the client of its assigned ``sid``.
        """
        sid = request.sid
        if "user" not in session:
            logger.warning("WebSocket connection refused – unauthenticated (sid=%s)", sid)
            return False  # reject connection

        logger.info("WebSocket connected: sid=%s user=%s", sid, session["user"])
        emit("connected", {"sid": sid})

    @socketio.on("disconnect")
    def handle_disconnect():
        """Log WebSocket teardown.

        Called automatically when the underlying TCP connection drops,
        the client calls ``socket.disconnect()``, or a transport error
        occurs.  No manual cleanup is required; Flask-SocketIO removes
        the client from all rooms it had joined.
        """
        sid = request.sid
        logger.info("WebSocket disconnected: sid=%s", sid)

    # ── health check ─────────────────────────────────────────────────────────

    @socketio.on("ping")
    def handle_ping(data):
        """Echo a ping back as a pong (bidirectional health check).

        Args:
            data (dict): Arbitrary payload sent by the client; typically
                         ``{ "timestamp": <epoch_ms> }``.
        """
        emit("pong", data)

    # ── progress subscription ─────────────────────────────────────────────────

    @socketio.on("subscribe_processing")
    def handle_subscribe(data):
        """Join the room for a specific async processing request.

        The client calls this after submitting a file via HTTP POST so
        that it can receive ``processing_progress`` / ``processing_complete``
        / ``processing_error`` events for that particular request.

        Args:
            data (dict): Must contain ``request_id`` (str) – the opaque
                         identifier returned by the HTTP upload endpoint.
        """
        request_id = (data or {}).get("request_id", "")
        if not request_id:
            emit("error", {"message": "request_id is required"})
            return

        room = PROCESSING_ROOM.format(request_id=request_id)
        join_room(room)
        logger.debug("sid=%s joined room %s", request.sid, room)
        emit("subscribed", {"request_id": request_id, "room": room})

    @socketio.on("unsubscribe_processing")
    def handle_unsubscribe(data):
        """Leave the progress room for a finished request.

        Args:
            data (dict): Must contain ``request_id`` (str).
        """
        request_id = (data or {}).get("request_id", "")
        if request_id:
            room = PROCESSING_ROOM.format(request_id=request_id)
            leave_room(room)
            logger.debug("sid=%s left room %s", request.sid, room)
