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
const { humanExecution, createContext } = require('..');

// Channels whose arguments are credential material (or a whole settings blob
// that contains it). `masterkey.save(event, password)` passes the password as a
// bare string, which the generic scrambler cannot recognise.
const CREDENTIAL_CHANNELS = /^(masterkey\.|crypto\.|secrets\.|get-api-token$|setting\.backup$)/;

// Fire-and-forget channels that would flood the log (keystroke traffic, resize
// storms, the renderer's own log relay).
const NOISY_ON_CHANNELS = new Set(['terminal.input', 'terminal.resize', 'log']);

/**
 * Caller identity for the audit line.
 *
 * `plugins.rpc` is the one channel that carries a third-party plugin's identity:
 * the id has already been checked against the installed manifest by the RPC
 * gate, so the trail can say `plugin:<id>` instead of a useless `plugin`.
 */
function callerFor(channel, payload) {
  if (channel === 'plugins.rpc' || channel === 'plugins.rpcSend') {
    const id = payload && typeof payload.pluginId === 'string' ? payload.pluginId.trim() : '';
    return id && /^[A-Za-z0-9._-]{1,64}$/.test(id) ? `plugin:${id}` : 'plugin';
  }
  return /^plugin/.test(channel) ? 'plugin' : 'ipc';
}

function argsFor(channel, payload) {
  if (CREDENTIAL_CHANNELS.test(channel)) return '[REDACTED]';
  // A plugin RPC payload is arbitrary third-party data (terminal output, file
  // contents, keystrokes). Record what was asked for, never the body.
  if (channel === 'plugins.rpc' || channel === 'plugins.rpcSend') {
    if (!payload || typeof payload !== 'object') return null;
    return { pluginId: payload.pluginId, kind: payload.kind, channel: payload.channel };
  }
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

  // Channel -> original listener, so a forwarded plugin call can reach the same
  // handler the renderer would have reached. Kept on ipcMain so there is no
  // second registry to drift out of sync with what is actually registered.
  const registry = ipcMain.__yaetIpcHandlers || { handle: new Map(), on: new Map() };
  ipcMain.__yaetIpcHandlers = registry;

  function wrapListener(channel, listener, { allowThrow }) {
    if (typeof listener !== 'function') return listener;
    const cached = wrapped.get(listener);
    if (cached && cached.channel === channel) return cached.fn;

    const fn = async function auditedIpcListener(event, ...rest) {
      const payload = rest.length === 1 ? rest[0] : (rest.length ? { args: rest } : null);
      // Plugin channels keep caller=plugin; core channels are caller=ipc.
      const source = callerFor(channel, payload);
      const context = createContext({
        source,
        // No actor id: `agent` in the audit trail is for agent identities, and
        // inventing 'ui' there would read as an agent called ui.
        actor: { kind: 'user' },
        toolName: channel,
      });

      try {
        return await humanExecution.run({
          action: { tool: channel },
          args: argsFor(channel, payload),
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
    if (typeof listener === 'function') registry.handle.set(channel, listener);
    return originalHandle(channel, wrapListener(channel, listener, { allowThrow: true }));
  };

  ipcMain.on = function auditedOn(channel, listener) {
    if (typeof listener === 'function') registry.on.set(channel, listener);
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

/**
 * The handler registered for `channel`, bypassing the audit wrapper.
 *
 * Only the plugin RPC gate uses this: it has already validated the channel and
 * writes its own ingress/result pair for the forwarded call, so going through
 * the wrapper again would double-count it.
 */
function getRegisteredHandler(ipcMain, kind, channel) {
  const registry = ipcMain && ipcMain.__yaetIpcHandlers;
  if (!registry) return null;
  const map = kind === 'handle' ? registry.handle : registry.on;
  return map.get(channel) || null;
}

module.exports = {
  installIpcAudit,
  getRegisteredHandler,
  CREDENTIAL_CHANNELS,
  NOISY_ON_CHANNELS,
  callerFor,
};
