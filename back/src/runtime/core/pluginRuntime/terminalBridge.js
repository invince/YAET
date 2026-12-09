/**
 * Main-process terminal map bridge (#306 D1-c).
 *
 * The core still talks to one real `Map` (`terminalMap`). For a terminal the
 * plugin owns, main stores a proxy entry whose `callback/resize/close` become
 * RPC messages to the child. Everything else about the Map stays native.
 *
 * Two ordering traps this file exists for:
 *  1. `terminalHandler` queues a resize as `map.set(id, {cols, rows})` when the
 *     terminal does not exist yet. That must not overwrite the proxy entry
 *     once the plugin has claimed the id.
 *  2. Deleting a plugin-owned id from main (e.g. the user closes the tab) must
 *     tell the child to close its real terminal, not just drop the proxy.
 */

const BRIDGED = Symbol.for('yaet.pluginTerminal.bridged');

function isQueueObject(value) {
  return value && typeof value === 'object' && typeof value.callback !== 'function';
}

function installTerminalBridge(realMap, { onInputMissing } = {}) {
  if (!realMap || typeof realMap.get !== 'function') {
    throw new Error('installTerminalBridge requires a Map-like terminalMap');
  }
  if (realMap[BRIDGED]) return realMap[BRIDGED];

  const originalSet = realMap.set.bind(realMap);
  const originalGet = realMap.get.bind(realMap);
  const originalDelete = realMap.delete.bind(realMap);
  const owners = new Map(); // id -> {pluginId, host, entry}

  function warn(host, message) {
    if (host && typeof host.warn === 'function') host.warn(message);
  }

  function notify(host, method, payload, id) {
    if (!host || typeof host.call !== 'function') return;
    try {
      const result = host.call(method, payload);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          const message = `[pluginTerminal] ${method} failed for ${id}: ${(err && err.message) || err}`;
          if (method === 'terminal.input' && typeof onInputMissing === 'function') {
            onInputMissing(id, err);
            return;
          }
          warn(host, message);
        });
      }
    } catch (err) {
      const message = `[pluginTerminal] ${method} failed for ${id}: ${(err && err.message) || err}`;
      if (method === 'terminal.input' && typeof onInputMissing === 'function') {
        onInputMissing(id, err);
        return;
      }
      warn(host, message);
    }
  }

  const bridge = {
    claim(id, pluginId, host, meta = {}) {
      const existing = originalGet(id);
      const queued = isQueueObject(existing);
      const hasQueuedSize = queued
        && (existing.cols !== undefined || existing.rows !== undefined);

      const cols = hasQueuedSize && existing.cols !== undefined
        ? existing.cols
        : (meta.cols !== undefined ? meta.cols : existing && existing.cols);
      const rows = hasQueuedSize && existing.rows !== undefined
        ? existing.rows
        : (meta.rows !== undefined ? meta.rows : existing && existing.rows);
      const type = meta.type !== undefined
        ? meta.type
        : (existing && existing.type);

      const entry = {
        type,
        cols,
        rows,
        __pluginTerminal: pluginId,
        callback(input) {
          notify(host, 'terminal.input', { id, data: input }, id);
        },
        resize(c, r) {
          notify(host, 'terminal.resize', { id, cols: c, rows: r }, id);
        },
        close() {
          notify(host, 'terminal.close', { id }, id);
        },
      };

      owners.set(id, { pluginId, host, entry });
      originalSet(id, entry);

      // The core may have queued a resize before the plugin built its terminal.
      // Replay that size so the child's local entry has the same cols/rows.
      if (hasQueuedSize) {
        notify(host, 'terminal.meta', {
          id,
          cols: existing.cols,
          rows: existing.rows,
        }, id);
      }
      return entry;
    },

    release(id) {
      const owned = owners.get(id);
      if (!owned) return false;
      owners.delete(id);
      const current = originalGet(id);
      if (!current || current.__pluginTerminal === owned.pluginId) originalDelete(id);
      return true;
    },

    releaseAllFor(pluginId) {
      for (const [id, owned] of [...owners]) {
        if (owned.pluginId === pluginId) bridge.release(id);
      }
    },

    isClaimed(id) {
      return owners.has(id);
    },

    /** #319: how many live terminals this plugin still owns. */
    countFor(pluginId) {
      let count = 0;
      for (const [, owned] of owners) {
        if (owned.pluginId === pluginId) count += 1;
      }
      return count;
    },
  };

  try {
    Object.defineProperty(realMap, BRIDGED, {
      value: bridge,
      enumerable: false,
      configurable: true,
    });
  } catch (_) {
    realMap[BRIDGED] = bridge;
  }

  realMap.set = function set(id, value) {
    const owned = owners.get(id);
    if (owned) {
      if (isQueueObject(value)) {
        const cols = value.cols !== undefined ? value.cols : owned.entry.cols;
        const rows = value.rows !== undefined ? value.rows : owned.entry.rows;
        owned.entry.cols = cols;
        owned.entry.rows = rows;
        notify(owned.host, 'terminal.meta', { id, cols, rows }, id);
        return this;
      }
      // Somebody is replacing the plugin's terminal outright; stop pretending
      // this id still belongs to the child.
      owners.delete(id);
    }
    return originalSet(id, value);
  };

  realMap.delete = function remove(id) {
    const owned = owners.get(id);
    if (owned) {
      notify(owned.host, 'terminal.close', { id }, id);
      owners.delete(id);
    }
    return originalDelete(id);
  };

  return bridge;
}

module.exports = { installTerminalBridge };
