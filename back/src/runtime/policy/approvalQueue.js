/**
 * One approval queue for every "may I?" in the app.
 *
 * The queue owns the pending table, the timeout and the event model. It does
 * not know what an action means — policy decides `ask`, this only carries the
 * request to a human and resolves it.
 *
 * Fail-closed is the default: no UI, a backgrounded view, a full queue, or an
 * already-aborted signal deny immediately. A headless caller must never sit on
 * a timeout it cannot answer (that looks like a hang/disconnect downstream).
 */
const { EventEmitter } = require('node:events');

const DEFAULT_TIMEOUT_MS = 60 * 1000;
const DEFAULT_MAX_PENDING = 20;

let seq = 0;

function newApprovalId() {
  seq += 1;
  return `apr_${Date.now().toString(36)}_${seq.toString(36)}`;
}

class ApprovalQueue extends EventEmitter {
  constructor(logOrOptions = {}, maybeOptions = {}) {
    super();
    // Accept both new ApprovalQueue({ log, timeoutMs }) and the runtime-wide
    // convention new ApprovalQueue(log, { timeoutMs }).
    const isLogger = logOrOptions && typeof logOrOptions === 'object'
      && (typeof logOrOptions.info === 'function' || typeof logOrOptions.warn === 'function');
    const options = isLogger ? { ...maybeOptions, log: logOrOptions } : (logOrOptions || {});
    const { log, timeoutMs = DEFAULT_TIMEOUT_MS, maxPending = DEFAULT_MAX_PENDING, now = Date.now, grantStore } = options;
    this.log = log || console;
    this.grantStore = grantStore || null;
    this.timeoutMs = timeoutMs;
    this.maxPending = maxPending;
    this.now = now;
    /** requestId -> { requestId, action, policyId, resolve, timer, createdAt, ... } */
    this._pending = new Map();
    /** grantKey -> expiresAt. In-memory only; persistence is #280. */
    this._grants = new Map();
  }

  get size() {
    return this._pending.size;
  }

  get grants() {
    return this._grants;
  }

  pending() {
    return Array.from(this._pending.values()).map((entry) => this._public(entry));
  }

  /**
   * Ask a human. Resolves with { approved, reason, trustSource? }.
   *
   * @param {object}   options
   * @param {object}   options.action     what policy decided to ask about
   * @param {string}   [options.policyId] rule that produced the ask
   * @param {boolean}  [options.uiPresent=true]  is there a UI that can answer?
   * @param {boolean}  [options.foreground=true] is that UI still on this work?
   * @param {number}   [options.timeoutMs] override the queue timeout (0 = none)
   * @param {AbortSignal} [options.signal] cancel when the run is stopped
   * @param {object}   [options.meta]     extra fields for the presenter
   * @param {string}   [options.grantScope] reuse one approval for this scope
   * @param {number}   [options.grantTtlMs] how long an approved grant lasts
   */
  request({
    action, policyId, uiPresent = true, foreground = true,
    timeoutMs = this.timeoutMs, signal, meta, grantScope, grantKey, grantTtlMs,
  } = {}) {
    const scope = grantScope || grantKey;
    if (uiPresent !== true) {
      return Promise.resolve(this._immediateDeny('No UI is available to approve this action.'));
    }
    if (foreground !== true) {
      return Promise.resolve(this._immediateDeny('The requesting view is not in the foreground.'));
    }
    if (scope && this.grantStore && this.grantStore.find(scope)) {
      return Promise.resolve({ approved: true, reason: null, trustSource: true, granted: true });
    }
    if (scope && this._isGranted(scope)) {
      return Promise.resolve({ approved: true, reason: null, trustSource: true, granted: true });
    }
    if (this._pending.size >= this.maxPending) {
      return Promise.resolve(this._immediateDeny('The approval queue is full.'));
    }
    if (signal && signal.aborted) {
      return Promise.resolve(this._immediateDeny('The request was cancelled.'));
    }

    const requestId = newApprovalId();
    return new Promise((resolve) => {
      const entry = {
        requestId,
        action,
        policyId,
        resolve,
        timer: null,
        createdAt: this.now(),
        meta: meta || null,
        signal: signal || null,
        onAbort: null,
        grantScope: scope || null,
        grantTtlMs: grantTtlMs || 0,
      };
      this._pending.set(requestId, entry);

      if (signal) {
        entry.onAbort = () => this.cancel(requestId, 'The request was cancelled.');
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.cancel(requestId, `Approval timed out after ${Math.round(timeoutMs / 1000)}s.`);
        }, timeoutMs);
        if (entry.timer.unref) entry.timer.unref();
      }

      this.emit('pending', this._public(entry));
    });
  }

  approve(requestId, { trustSource = false, reason = null } = {}) {
    return this._settle(requestId, { approved: true, reason, trustSource: !!trustSource });
  }

  reject(requestId, reason = 'Rejected by user') {
    return this._settle(requestId, { approved: false, reason, trustSource: false });
  }

  cancel(requestId, reason = 'The request was cancelled.') {
    return this._settle(requestId, { approved: false, reason, trustSource: false, cancelled: true });
  }

  /** Cancel every pending request whose entry matches `predicate(entry)`. */
  cancelWhere(predicate, reason = 'The request was cancelled.') {
    let cancelled = 0;
    for (const entry of Array.from(this._pending.values())) {
      if (!predicate || predicate(entry)) {
        if (this.cancel(entry.requestId, reason)) cancelled += 1;
      }
    }
    return cancelled;
  }

  /** Drop every grant whose key starts with `prefix`. */
  clearGrants(prefix = '') {
    if (this.grantStore) {
      // Memory is updated synchronously; the file write settles after.
      Promise.resolve(this.grantStore.revokeScopePrefix(prefix)).catch((err) => {
        this.log.warn?.(`Approval grants: revoke failed: ${err.message}`);
      });
    }
    let cleared = 0;
    for (const key of Array.from(this._grants.keys())) {
      if (key.startsWith(prefix)) {
        this._grants.delete(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  _isGranted(grantKey) {
    const expiresAt = this._grants.get(grantKey);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this._grants.delete(grantKey);
      return false;
    }
    return true;
  }

  _settle(requestId, outcome) {
    const entry = this._pending.get(requestId);
    if (!entry) return false;
    this._pending.delete(requestId);
    this._cleanup(entry);
    if (outcome.approved && outcome.trustSource && entry.grantScope && entry.grantTtlMs > 0) {
      if (this.grantStore) {
        Promise.resolve(this.grantStore.issue({
          scope: entry.grantScope,
          policyId: entry.policyId,
          ttlMs: entry.grantTtlMs,
          requestId: entry.requestId,
        })).catch((err) => this.log.warn?.(`Approval grants: persist failed: ${err.message}`));
      } else {
        this._grants.set(entry.grantScope, this.now() + entry.grantTtlMs);
      }
    }
    const event = { ...this._public(entry), ...outcome };
    this.emit(outcome.approved ? 'approved' : 'rejected', event);
    entry.resolve(outcome);
    return true;
  }

  _cleanup(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = null;
    }
  }

  _public(entry) {
    return {
      requestId: entry.requestId,
      action: entry.action,
      policyId: entry.policyId,
      createdAt: entry.createdAt,
      ...(entry.meta || {}),
    };
  }

  _immediateDeny(reason) {
    return { approved: false, reason, trustSource: false };
  }
}

module.exports = {
  ApprovalQueue,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_PENDING,
};
