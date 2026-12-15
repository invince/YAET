/**
 * Main-process connector bridge (#306 D1-d).
 *
 * A plugin child that calls `runtimeAPI.registerConnector(type, factory)` owns a
 * factory that can only run inside the child. Main registers a *proxy* factory in
 * the shared connector registry so `createConnector(type)` keeps working for the
 * built-in AI and the session tools - the alternative is silently losing the
 * connector when external plugins leave the main process.
 *
 * Ownership is decided here, never by the child: the type must equal the
 * plugin's own `manifest.profileType`, and a type another plugin already
 * registered is refused (overwriting it would hijack someone else's session
 * construction).
 */

const { createRemoteConnector } = require('./remoteConnector');
const { rebuildError } = require('./protocol');

// type -> { pluginId, bridge }. Shared across instances so a reload (old bridge
// disposed, new child spawned) can reclaim its own type, while another plugin
// stays refused.
const owners = new Map();

function resetConnectorOwners() {
  owners.clear();
}

class ConnectorBridge {
  constructor({ pluginId, declaredType, registry, sendToChild, log }) {
    this.pluginId = pluginId || 'unknown';
    this.declaredType = declaredType || null;
    this.registry = registry || null;
    this.sendToChild = typeof sendToChild === 'function' ? sendToChild : () => {};
    this.log = log || { info() {}, warn() {}, error() {} };

    this._pending = new Map(); // callId -> {resolve, reject}
    this._emitters = new Map(); // handleId -> EventEmitter-like (remote connector proxy)
    this._nextId = 0;
    this._dead = false;
    this.types = new Set();
  }

  get dead() {
    return this._dead;
  }

  /** #319: connector creates/calls still waiting on the child. */
  inFlight() {
    return this._pending.size;
  }

  /**
   * @returns {{ok: boolean, code?: string, message?: string}}
   */
  registerType(type) {
    if (this._dead) {
      return { ok: false, code: 'PLUGIN_RUNTIME_GONE', message: 'Plugin runtime is gone' };
    }
    if (typeof type !== 'string' || !type) {
      return { ok: false, code: 'CONNECTOR_TYPE_INVALID', message: 'Connector type must be a string' };
    }
    if (!this.registry || typeof this.registry.registerConnector !== 'function') {
      return { ok: false, code: 'CONNECTOR_REGISTRY_UNAVAILABLE', message: 'No connector registry in this host' };
    }
    if (type !== this.declaredType) {
      this.log.warn(
        `[pluginRuntime] ${this.pluginId} refused connector type '${type}' `
        + `(declared: ${this.declaredType}) (CONNECTOR_TYPE_MISMATCH)`,
      );
      return {
        ok: false,
        code: 'CONNECTOR_TYPE_MISMATCH',
        message: `Connector type '${type}' is not this plugin's profileType`,
      };
    }

    // #317: a lazy placeholder is not an owner - it exists precisely so this
    // registration can replace it once the child is up.
    const lazy = typeof this.registry.isLazy === 'function' && this.registry.isLazy(type);
    const existing = owners.get(type);
    if (!lazy && !existing && typeof this.registry.hasConnector === 'function' && this.registry.hasConnector(type)) {
      // Registered by core, a bundled plugin or an earlier mechanism: the owner
      // map cannot see those, but overwriting them would hijack someone else's
      // session construction all the same.
      this.log.warn(
        `[pluginRuntime] ${this.pluginId} refused connector type '${type}': `
        + 'already registered outside the plugin runtime (CONNECTOR_TAKEN)',
      );
      return {
        ok: false,
        code: 'CONNECTOR_TAKEN',
        message: `Connector type '${type}' is already registered`,
      };
    }
    if (existing) {
      // A reload disposes the old bridge and spawns a new child for the same
      // plugin; that plugin must be able to reclaim its own type.
      const ownReload = existing.pluginId === this.pluginId
        && existing.bridge !== this
        && typeof existing.bridge.isDead === 'function'
        && existing.bridge.isDead();
      if (!ownReload) {
        const owner = existing.pluginId === this.pluginId ? 'this plugin' : existing.pluginId;
        this.log.warn(
          `[pluginRuntime] ${this.pluginId} refused connector type '${type}': `
          + `already registered by ${owner} (CONNECTOR_TAKEN)`,
        );
        return {
          ok: false,
          code: 'CONNECTOR_TAKEN',
          message: `Connector type '${type}' is already registered by ${owner}`,
        };
      }
    }

    const host = {
      create: (connectorType, config) => this._create(connectorType, config),
      call: (handleId, method, args) => this._call(handleId, method, args),
      alive: () => !this._dead,
      // #338: the remote connector proxy registers its local EventEmitter
      // under the child handle id so `connector.event` can be re-emitted on it.
      registerEmitter: (handleId, emitter) => {
        if (handleId != null && emitter && typeof emitter.emit === 'function') {
          this._emitters.set(String(handleId), emitter);
        }
      },
    };
    try {
      // The registry factory signature is (log, config); the proxy is lazy, so
      // the session is only built when the first method is called.
      this.registry.registerConnector(type, (log, config) => createRemoteConnector({ type, config, host }));
      if (lazy && typeof this.registry.settleLazy === 'function') this.registry.settleLazy(type);
    } catch (err) {
      return { ok: false, code: 'CONNECTOR_REGISTER_FAILED', message: err.message };
    }
    owners.set(type, { pluginId: this.pluginId, bridge: this });
    this.types.add(type);
    return { ok: true };
  }

  isDead() {
    return this._dead;
  }

  dispose() {
    this._dead = true;
    this._emitters.clear();
    for (const [, pending] of this._pending) {
      pending.reject(Object.assign(
        new Error(`Plugin '${this.pluginId}' exited`),
        { code: 'PLUGIN_RUNTIME_GONE' },
      ));
    }
    this._pending.clear();
    // Owners stay listed on purpose: a reload spawns a new bridge for the same
    // plugin and must be able to reclaim its own type, while another plugin
    // still gets CONNECTOR_TAKEN.
  }

  handleCreated(msg) {
    const pending = this._pending.get(msg.callId);
    if (!pending) return;
    this._pending.delete(msg.callId);
    pending.resolve(msg.handleId);
  }

  handleCallResult(msg) {
    const pending = this._pending.get(msg.callId);
    if (!pending) return;
    this._pending.delete(msg.callId);
    if (msg.ok) {
      pending.resolve(msg.value === undefined ? null : msg.value);
      return;
    }
    // #337: rebuildError copies code + details (+ cause) back onto the Error.
    // The old inline rebuild kept only message/code, so every details payload
    // (host/port/fingerprint for HOST_KEY_UNKNOWN) died at this boundary.
    const error = rebuildError(msg.error, 'Plugin connector call failed', 'CONNECTOR_CALL_FAILED');
    pending.reject(error);
  }

  /**
   * #338: `connector.event` from the child, re-emitted on the proxy session
   * that owns this handle. A throwing subscriber (or an `error` event with
   * no listener, which EventEmitter special-cases into a throw) must never
   * propagate back into the transport dispatch and kill the host (#339):
   * log it and drop the event instead.
   */
  handleEvent(msg) {
    const emitter = this._emitters.get(String(msg.handleId));
    if (!emitter) return;
    try {
      emitter.emit(msg.name, msg.payload);
    } catch (err) {
      this.log.warn(
        `[pluginRuntime] connector session ${msg.handleId} '${msg.name}' handler failed: ${(err && err.message) || err}`,
      );
    }
  }

  _request(message, expect = 'connector.call.result') {
    if (this._dead) {
      return Promise.reject(Object.assign(
        new Error('Plugin runtime is gone'),
        { code: 'PLUGIN_RUNTIME_GONE' },
      ));
    }
    const callId = String(this._nextId++);
    return new Promise((resolve, reject) => {
      this._pending.set(callId, { resolve, reject, expect });
      try {
        this.sendToChild({ ...message, callId });
      } catch (err) {
        this._pending.delete(callId);
        reject(err);
      }
    });
  }

  _create(type, config) {
    return this._request({ t: 'connector.create', type, config }, 'connector.created');
  }

  _call(handleId, method, args) {
    return this._request({ t: 'connector.call', handleId, method, args });
  }
}

module.exports = { ConnectorBridge, resetConnectorOwners };
