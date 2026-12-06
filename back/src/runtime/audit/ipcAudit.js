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
 * The wrapper delegates to `humanExecution.run()`: that runner writes the
 * ingress/result pair and derives verb/effect from the entry table in
 * `runtime/policy/action.js`. This file no longer keeps a privilege list.
 *
 * Credential-bearing channels never get their arguments recorded (a password
 * sent as a bare string would otherwise land in the log verbatim). That is a
 * separate concern from "is this privileged" and the policy table cannot answer
 * it, so CREDENTIAL_CHANNELS stays here. NOISY_ON_CHANNELS likewise answers
 * "should this be audited at all", not "what does it do".
 */
const { humanExecution, createContext } = require('../execution');

// Channels whose arguments are credential material (or a whole settings blob
// that contains it). `masterkey.save(event, password)` passes the password as a
// bare string, which the generic scrambler cannot recognise.
const CREDENTIAL_CHANNELS = /^(masterkey\.|crypto\.|secrets\.|get-api-token$|setting\.backup$)/;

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
      // Plugin channels keep caller=plugin; core channels are caller=ipc.
      const source = callerFor(channel);
      const context = createContext({
        source,
        // No actor id: `agent` in the audit trail is for agent identities, and
        // inventing 'ui' there would read as an agent called ui.
        actor: { kind: 'user' },
        toolName: channel,
      });
      context.args = argsFor(channel, payload);

      try {
        return await humanExecution.run({
          action: { tool: channel },
          context,
          execute: () => listener(event, ...rest),
        });
      } catch (error) {
        // `handle` reports an audit refusal to the caller. `on` has no reply
        // channel, so swallowing it here is the only way to avoid an unhandled
        // rejection; the listener was never run (humanExecution throws before
        // execute for privilege).
        if (!allowThrow && error && error.code === 'AUDIT_UNAVAILABLE') {
          try { log.error(`[audit] refusing ${channel}: ${error.message}`); } catch { /* ignore */ }
          return undefined;
        }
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
  NOISY_ON_CHANNELS,
  callerFor,
};
