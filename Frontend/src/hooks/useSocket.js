/**
 * useSocket – React hook that manages a Socket.IO client connection.
 *
 * Connection lifecycle
 * --------------------
 * The socket is created lazily on the first render and reused for the
 * lifetime of the component tree that calls this hook.  The socket is
 * disconnected automatically when the consuming component unmounts.
 *
 * Authentication
 * --------------
 * The socket uses the browser's session cookie (``credentials: true``)
 * so Flask-SocketIO sees the same signed session as regular HTTP routes.
 * Unauthenticated sockets are rejected server-side during the ``connect``
 * handler; the ``connect_error`` event is fired in that case.
 *
 * Bidirectional progress tracking
 * --------------------------------
 * 1. The caller obtains a ``request_id`` from the HTTP upload response
 *    (or generates one before the upload).
 * 2. ``subscribeProcessing(requestId, callbacks)`` joins the server-side
 *    room and wires up progress/complete/error callbacks.
 * 3. The server emits ``processing_progress`` / ``processing_complete`` /
 *    ``processing_error`` events which invoke the registered callbacks.
 * 4. ``unsubscribeProcessing(requestId)`` leaves the room and removes
 *    the listeners when the caller no longer needs updates.
 *
 * @module useSocket
 */

import { useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';

const SOCKET_URL = 'http://localhost:5000';

/**
 * @typedef {Object} ProcessingCallbacks
 * @property {function({stage: string, message: string, percent: number}): void} [onProgress]
 * @property {function({result: *}): void}                                        [onComplete]
 * @property {function({error: string}): void}                                    [onError]
 */

/**
 * React hook that owns a Socket.IO connection to the MSM backend.
 *
 * @returns {{
 *   socket: import('socket.io-client').Socket | null,
 *   subscribeProcessing: (requestId: string, callbacks: ProcessingCallbacks) => void,
 *   unsubscribeProcessing: (requestId: string) => void,
 * }}
 */
export function useSocket() {
  const socketRef = useRef(null);
  /** @type {React.MutableRefObject<Map<string, ProcessingCallbacks>>} */
  const subsRef = useRef(new Map());

  // Initialise the socket once on mount.
  useEffect(() => {
    const socket = io(SOCKET_URL, {
      // Send the session cookie so Flask-SocketIO can authenticate.
      withCredentials: true,
      // Prefer WebSocket transport; fall back to HTTP long-polling.
      transports: ['websocket', 'polling'],
      // Reconnect automatically with exponential back-off.
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
    });

    socketRef.current = socket;

    // ── server → client listeners ──────────────────────────────────────────
    socket.on('connected', ({ sid }) => {
      console.debug('[socket] connected, sid=%s', sid);
    });

    socket.on('connect_error', (err) => {
      console.error('[socket] connect_error:', err.message);
    });

    /**
     * Route incoming progress events to the registered subscriber for
     * the given ``request_id``.
     */
    socket.on('processing_progress', (data) => {
      const cb = subsRef.current.get(data.request_id);
      if (cb?.onProgress) cb.onProgress(data);
    });

    socket.on('processing_complete', (data) => {
      const cb = subsRef.current.get(data.request_id);
      if (cb?.onComplete) cb.onComplete(data);
    });

    socket.on('processing_error', (data) => {
      const cb = subsRef.current.get(data.request_id);
      if (cb?.onError) cb.onError(data);
    });

    // Teardown: disconnect when the component tree unmounts.
    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, []);

  /**
   * Join the server-side progress room for *requestId* and register
   * progress / complete / error callbacks.
   *
   * @param {string}              requestId
   * @param {ProcessingCallbacks} callbacks
   */
  const subscribeProcessing = useCallback((requestId, callbacks) => {
    if (!socketRef.current || !requestId) return;
    subsRef.current.set(requestId, callbacks);
    socketRef.current.emit('subscribe_processing', { request_id: requestId });
  }, []);

  /**
   * Leave the server-side progress room and remove local callbacks.
   *
   * @param {string} requestId
   */
  const unsubscribeProcessing = useCallback((requestId) => {
    if (!socketRef.current || !requestId) return;
    subsRef.current.delete(requestId);
    socketRef.current.emit('unsubscribe_processing', { request_id: requestId });
  }, []);

  return {
    socket: socketRef.current,
    subscribeProcessing,
    unsubscribeProcessing,
  };
}
