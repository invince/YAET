/**
 * Terminal map shim for the plugin child (#306 D1-c).
 *
 * The plugin still calls `terminalMap.set(id, entry)` and reads the entry back
 * synchronously, but the entry never leaves this process. Main holds a proxy
 * entry for the same id and forwards input/resize/close here; this class keeps
 * the local mirror and replays those calls onto the plugin's real entry.
 */

function createTerminalMap({ send, onWarn } = {}) {
  const local = new Map();
  const warn = typeof onWarn === 'function'
    ? onWarn
    : (...parts) => {
      try {
        send({ t: 'log', level: 'warn', parts });
      } catch (_) {
        /* no IPC left: nothing useful to do */
      }
    };

  function setMeta(id, cols, rows) {
    const entry = local.get(id);
    if (!entry || typeof entry !== 'object') return;
    if (cols !== undefined) entry.cols = cols;
    if (rows !== undefined) entry.rows = rows;
  }

  function runResize(entry, cols, rows) {
    if (typeof entry.resize !== 'function') return;
    try {
      const result = entry.resize(cols, rows);
      if (result && typeof result.then === 'function') {
        result.catch((err) => warn(`[terminalMap] resize failed for ${entry.id || ''}: ${err && err.message}`));
      }
    } catch (err) {
      warn(`[terminalMap] resize failed: ${err && err.message}`);
    }
  }

  return {
    get(id) {
      return local.get(id);
    },

    set(id, entry) {
      local.set(id, entry);
      const meta = { type: entry && entry.type, cols: entry && entry.cols, rows: entry && entry.rows };
      send({ t: 'terminal.register', id, meta });
      return this;
    },

    delete(id) {
      const existed = local.delete(id);
      send({ t: 'terminal.unregister', id });
      return existed;
    },

    has(id) {
      return local.has(id);
    },

    keys() {
      return local.keys();
    },

    values() {
      return local.values();
    },

    entries() {
      return local.entries();
    },

    forEach(callback, thisArg) {
      local.forEach((value, key) => callback.call(thisArg, value, key, this));
    },

    clear() {
      for (const id of [...local.keys()]) this.delete(id);
    },

    get size() {
      return local.size;
    },

    // ── main -> child dispatchers ─────────────────────────────────────
    handleInput({ id, data } = {}) {
      const entry = local.get(id);
      const callback = entry && entry.callback;
      if (typeof callback !== 'function') {
        warn(`[terminalMap] input for unknown terminal ${id}`);
        return;
      }
      callback(data, id);
    },

    handleResize({ id, cols, rows } = {}) {
      const entry = local.get(id);
      if (!entry) {
        warn(`[terminalMap] resize for unknown terminal ${id}`);
        return;
      }
      if (typeof entry.resize === 'function') runResize(entry, cols, rows);
      else setMeta(id, cols, rows);
    },

    handleClose({ id } = {}) {
      const entry = local.get(id);
      if (entry) {
        if (typeof entry.close === 'function') {
          try {
            const result = entry.close();
            if (result && typeof result.then === 'function') {
              result.catch((err) => warn(`[terminalMap] close failed for ${id}: ${err && err.message}`));
            }
          } catch (err) {
            warn(`[terminalMap] close failed for ${id}: ${err && err.message}`);
          }
        }
        local.delete(id);
      }
    },

    handleMeta({ id, cols, rows } = {}) {
      setMeta(id, cols, rows);
    },
  };
}

module.exports = { createTerminalMap };
