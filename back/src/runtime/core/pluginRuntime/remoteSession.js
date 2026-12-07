/**
 * Main-process proxy for a session that lives in a plugin child (#306 D1-c).
 *
 * It looks like a connector session to `SessionRegistry`/`sessionAttach`:
 * an EventEmitter with `write/connect/close/resize/isAlive`. Every method is
 * an RPC to the child; events arrive as `session.event` messages emitted onto
 * this object. The real stream never crosses the process boundary.
 */

const { EventEmitter } = require('events');

class RemoteSession extends EventEmitter {
  constructor({ id, type, owner, host }) {
    super();
    this.id = id;
    this.type = type;
    this.owner = owner;
    this._host = host || {};
    this._alive = true;
    this._connected = true;

    // `sessionAttach` reads `session.stream && session.stream.destroyed`; keep
    // the property present and null so liveness is decided by `isAlive()`.
    this.stream = null;

    this.on('disconnect', () => {
      this._alive = false;
      this._connected = false;
    });
  }

  _call(method, args) {
    return this._host.call(method, args);
  }

  _warn(message) {
    if (this._host && typeof this._host.warn === 'function') this._host.warn(message);
  }

  write(data) {
    return this._call('write', [data]);
  }

  connect(opts) {
    return this._call('connect', [opts]);
  }

  resize(cols, rows) {
    return this._call('resize', [cols, rows]);
  }

  isAlive() {
    return this._alive;
  }

  isConnected() {
    return this._alive;
  }

  async close() {
    try {
      await this._call('close', []);
    } catch (err) {
      this._warn(`[pluginRuntime] session ${this.id} close failed: ${(err && err.message) || err}`);
    }
  }
}

module.exports = { RemoteSession };
