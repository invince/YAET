/**
 * Audit coverage for the human entry points: Electron IPC and the CLI.
 *
 * Every agent tool call is audited by the policy layer (ingress / decision /
 * result). IPC and CLI deliberately do **not** go through the policy — a human
 * clicking a menu item, or an operator running `known-hosts pin`, is the
 * principal, not a subject of the agent policy. That leaves exactly one
 * obligation on this path: whatever a human (or a plugin, or a compromised
 * renderer) asked the main process to do must be written down afterwards.
 *
 * Coverage is installed once, at the top of the IPC handler registration, by
 * wrapping `ipcMain.handle` / `ipcMain.on`. Wrapping (instead of editing all
 * ~70 call sites) means a handler added later, or one registered by an external
 * plugin, is audited automatically — forgetting to opt in is impossible.
 *
 * Records use the same shape as the agent trail, with `caller` set to
 * `ipc` / `plugin` / `cli`, so one log answers "who did this" for every entry
 * point. There is no `decision` phase here: nothing decided, a human acted.
 *
 * Credential-bearing channels never get their arguments recorded (a password
 * sent as a bare string would otherwise land in the log verbatim), and the
 * privilege channels fail closed when the log cannot be written.
 */
const {
  newRequestId,
  recordIngress,
  recordResult,
  resolveTarget,
} = require('./auditLog');

// Channels whose arguments are credential material (or a whole settings blob
// that contains it). `masterkey.save(event, password)` passes the password as a
// bare string, which the generic scrambler cannot recognise.
const CREDENTIAL_CHANNELS = /^(masterkey\.|crypto\.|secrets\.|get-api-token$|setting\.backup$)/;

// Channels that escalate privilege or rewrite the trust store: their audit
// entry is a precondition, not an afterthought.
const PRIVILEGE_CHANNELS = /^(masterkey\.(save|delete|change)$|known-hosts\.(add|import|remove)$)/;

// Fire-and-forget channels that would flood the log (keystroke traffic, resize
// storms, the renderer's own log relay).
const NOISY_ON_CHANNELS = new Set(['terminal.input', 'terminal.resize', 'log']);

function callerFor(channel) {
  return /^plugin/.test(channel) ? 'plugin' : 'ipc';
}

function argsFor(channel, payload) {
  if (CREDENTIAL_CHANNELS.test(channel)) return '[REDACTED]';
  if (payload === undefined) return null;
  // A bare string is a path / filename / command in every non-credential
  // channel; the audit writer scrubs inline secrets from strings already.
  return payload;
}

function targetFor(channel, payload) {
  if (CREDENTIAL_CHANNELS.test(channel)) return channel;
  const resolved = resolveTarget(payload);
  if (resolved) return resolved;
  if (typeof payload === 'string' && payload.length <= 512) return payload;
  if (payload && typeof payload === 'object' && payload.path) return String(payload.path);
  return null;
}

function resultOk(result) {
  if (!result || typeof result !== 'object') return true;
  if (typeof result.ok === 'boolean') return result.ok;
  if (result.isError === true) return false;
  return true;
}

function resultExitCode(result, error) {
  if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'exitCode')) {
    return result.exitCode;
  }
  if (error && typeof error === 'object' && Object.prototype.hasOwnProperty.call(error, 'exitCode')) {
    return error.exitCode;
  }
  return null;
}

function auditError(channel) {
  const error = new Error(`The audit log could not be written for a privilege action (${channel}).`);
  error.code = 'AUDIT_UNAVAILABLE';
  return error;
}

/**
 * Wrap `ipcMain.handle` / `ipcMain.on` so every subsequent registration writes
 * an ingress + result pair. Handlers registered before this call are not
 * covered, so install it first (electronMain does).
 */
function installIpcAudit({ ipcMain, log = console, clock = () => Date.now() } = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.on !== 'function') {
    return () => {};
  }
  if (ipcMain.__yaetIpcAuditInstalled) return ipcMain.__yaetIpcAuditUninstall || (() => {});

  const originalHandle = ipcMain.handle.bind(ipcMain);
  const originalOn = ipcMain.on.bind(ipcMain);
  const wrapped = new WeakMap();

  function wrapListener(channel, listener, { allowThrow }) {
    if (typeof listener !== 'function') return listener;
    const cached = wrapped.get(listener);
    if (cached && cached.channel === channel) return cached.fn;

    const fn = async function auditedIpcListener(event, ...rest) {
      const payload = rest.length === 1 ? rest[0] : (rest.length ? { args: rest } : null);
      const requestId = newRequestId();
      const caller = callerFor(channel);
      const startedAt = clock();

      const ingressOk = recordIngress({
        requestId,
        caller,
        tool: channel,
        args: argsFor(channel, payload),
        target: targetFor(channel, payload),
      });

      if (!ingressOk && PRIVILEGE_CHANNELS.test(channel)) {
        const error = auditError(channel);
        try { log.error(`[audit] refusing ${channel}: ${error.message}`); } catch { /* ignore */ }
        // `handle` reports the refusal to the caller; `on` has no reply channel,
        // so the listener simply does not run.
        if (allowThrow) throw error;
        return undefined;
      }

      try {
        const result = await listener(event, ...rest);
        recordResult({
          requestId,
          caller,
          tool: channel,
          ok: resultOk(result),
          exitCode: resultExitCode(result, null),
          durationMs: clock() - startedAt,
        });
        return result;
      } catch (error) {
        recordResult({
          requestId,
          caller,
          tool: channel,
          ok: false,
          exitCode: resultExitCode(null, error),
          errorCode: (error && (error.code || error.name)) || 'ERROR',
          durationMs: clock() - startedAt,
        });
        throw error;
      }
    };

    wrapped.set(listener, { channel, fn });
    return fn;
  }

  ipcMain.handle = function auditedHandle(channel, listener) {
    return originalHandle(channel, wrapListener(channel, listener, { allowThrow: true }));
  };

  ipcMain.on = function auditedOn(channel, listener) {
    if (NOISY_ON_CHANNELS.has(channel)) return originalOn(channel, listener);
    return originalOn(channel, wrapListener(channel, listener, { allowThrow: false }));
  };

  const uninstall = () => {
    ipcMain.handle = originalHandle;
    ipcMain.on = originalOn;
    delete ipcMain.__yaetIpcAuditInstalled;
    delete ipcMain.__yaetIpcAuditUninstall;
  };
  ipcMain.__yaetIpcAuditInstalled = true;
  ipcMain.__yaetIpcAuditUninstall = uninstall;
  return uninstall;
}

module.exports = {
  installIpcAudit,
  CREDENTIAL_CHANNELS,
  PRIVILEGE_CHANNELS,
  NOISY_ON_CHANNELS,
  callerFor,
};
