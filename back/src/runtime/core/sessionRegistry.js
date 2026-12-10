// A connector may be a proxy whose probes are async (out-of-process runtime,
// lazy connector). This check is synchronous, so an unsettled probe counts as
// "alive" (same as the stateless fallback below) - but its rejection must be
// handled, not left as an unhandledRejection.
function settleProbe(value) {
  if (value && typeof value.then === 'function') {
    value.catch(() => {});
    return true;
  }
  return !!value;
}

// P1-4: single liveness probe for all connector kinds. Method probes first
// (overridable per connector), then the conventional _connected flag, then
// true — stateless connectors (file explorers) are always usable.
function isSessionAlive(session) {
  if (!session) return false;
  try {
    if (typeof session.isAlive === 'function') return settleProbe(session.isAlive());
    if (typeof session.isConnected === 'function') return settleProbe(session.isConnected());
  } catch (_) {
    return false;
  }
  if (session._connected !== undefined) return !!session._connected;
  return true;
}

/**
 * Single registry for every session kind (UI tabs, AI chat sessions and the
 * headless session_* tools). Entries keep a small line buffer for context
 * injection; the PTY tool implementation keeps its own byte buffer/offsets on
 * the same entry, so both views share one object.
 *
 * Map-compatible (`get/set/delete/entries/values/size`) so
 * runtime/session/sessionAttach.js can use it directly.
 */
class SessionRegistry {
  constructor(options = {}) {
    this._sessions = new Map();
    this._maxBufferLines = options.maxBufferLines || 50;
  }

  get maxBufferLines() {
    return this._maxBufferLines;
  }

  set maxBufferLines(n) {
    if (n >= 10) this._maxBufferLines = n;
  }

  get size() {
    return this._sessions.size;
  }

  _attachLineBuffer(id, entry, { unregisterOnDisconnect = false } = {}) {
    if (entry._lineTracked) return;
    if (!entry.session || typeof entry.session.on !== 'function') return;
    entry._lineTracked = true;

    // A proxy connector's `on` may reject asynchronously (the backend does not
    // implement events). Attaching failed is harmless; an unhandled rejection
    // is not.
    const attach = (ret) => {
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    };

    attach(entry.session.on('output', ({ data } = {}) => {
      entry.buffer.push({ ts: Date.now(), data });
      if (entry.buffer.length > this._maxBufferLines) {
        entry.buffer.splice(0, entry.buffer.length - this._maxBufferLines);
      }
    }));

    if (unregisterOnDisconnect) {
      attach(entry.session.on('disconnect', () => {
        this.unregister(id);
      }));
    }
  }

  register(id, type, owner, session, chatSessionId) {
    const entry = {
      id,
      type,
      owner,
      session,
      chatSessionId,
      buffer: [],
      createdAt: Date.now(),
    };
    this._attachLineBuffer(id, entry, { unregisterOnDisconnect: true });
    this._sessions.set(id, entry);
    return entry;
  }

  // Map-compatible write used by runtime/session/sessionAttach.js. The entry is
  // created by the caller (with owner/chatSessionId), so only fill in the fields
  // the registry itself needs.
  set(id, entry) {
    if (!entry || typeof entry !== 'object') return this;
    if (!Array.isArray(entry.buffer)) entry.buffer = [];
    if (entry.chatSessionId === undefined) entry.chatSessionId = null;
    if (entry.createdAt === undefined) entry.createdAt = Date.now();
    this._attachLineBuffer(id, entry, { unregisterOnDisconnect: false });
    this._sessions.set(id, entry);
    return this;
  }

  delete(id) {
    return this._sessions.delete(id);
  }

  entries() {
    return this._sessions.entries();
  }

  values() {
    return this._sessions.values();
  }

  unregister(id) {
    this._sessions.delete(id);
  }

  get(id) {
    return this._sessions.get(id);
  }

  list(owner) {
    const result = [];
    for (const entry of this._sessions.values()) {
      if (owner && entry.owner !== owner) continue;
      result.push({
        id: entry.id,
        type: entry.type,
        owner: entry.owner,
        chatSessionId: entry.chatSessionId,
        runningSince: entry.createdAt,
      });
    }
    return result;
  }

  read(id, lastN) {
    const entry = this._sessions.get(id);
    if (!entry) return null;

    const n = lastN || this._maxBufferLines;
    const output = entry.buffer.slice(-n);
    const isRunning = isSessionAlive(entry.session);

    return {
      id: entry.id,
      type: entry.type,
      owner: entry.owner,
      running: isRunning,
      output,
    };
  }
}

module.exports = { SessionRegistry, isSessionAlive };
