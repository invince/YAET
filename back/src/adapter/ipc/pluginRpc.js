/**
 * `plugins.rpc` — the only door an external plugin has into the main process.
 *
 * An external plugin runs in a sandboxed iframe and therefore has no
 * `window.electronAPI`. It asks the host (renderer) to forward a call; the host
 * validates the channel against that plugin's manifest and then calls
 * `plugins.rpc`. This module is the second gate, and the one that counts: the
 * renderer is our code, but it could be compromised by a bug, and a plugin must
 * not be able to widen its own access by talking to it cleverly.
 *
 * Order of decisions (see runtime/core/pluginChannels.js):
 *
 *   1. the plugin id must resolve to an installed **external** plugin
 *   2. the channel must be declared for this kind in its manifest
 *   3. the channel must not be a crown jewel — checked *before* the declaration,
 *      so a manifest that declares `masterkey.match` is still refused
 *
 * Anything else is refused with a stable code and written to the audit trail as
 * `caller: "plugin:<id>"` with the request metadata but never the payload.
 */
const fs = require('node:fs');
const path = require('node:path');
const { getAppConfigPath } = require('../../runtime/services/envConfig');
const { checkChannel } = require('../../runtime/core/pluginChannels');
const { ENTRY_VERBS, TOOL_VERBS, effectForVerb } = require('../../runtime/policy/action');
const { getRegisteredHandler } = require('../../runtime/execution/entries/ipc');

const PLUGIN_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function pluginDir(pluginId) {
  return path.join(getAppConfigPath(), 'plugins', pluginId);
}

/**
 * Read an installed external plugin's manifest.
 * The id is validated before it is joined into a path — no traversal, ever.
 */
function readExternalManifest(pluginId, { dir = null } = {}) {
  if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) return null;
  const base = dir || pluginDir(pluginId);
  const manifestPath = path.join(base, 'manifest.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object') return null;
    // The directory name is the identity; a manifest cannot claim another id.
    if (manifest.id && manifest.id !== pluginId) return null;
    return manifest;
  } catch {
    return null;
  }
}

/**
 * Build the dispatcher. Dependencies are injected so this is testable without
 * Electron: `getHandler(kind, channel)` returns the registered listener.
 */
function createPluginRpc({ getManifest = readExternalManifest, getHandler, log = console, onDeny = null } = {}) {
  function refuse(pluginId, kind, channel, verdict) {
    // Audit writing is owned by the lifecycle/host (hard rule 1: adapters
    // never import runtime/audit), so the composition root injects onDeny.
    if (typeof onDeny === 'function') {
      try { onDeny({ pluginId, surface: 'channel', name: `${kind}:${channel}`, code: verdict.code, message: verdict.message }); } catch {}
    }
    log.warn?.(`[plugin-rpc] ${pluginId || '?'} ${kind} ${channel || '?'} → ${verdict.code}`);
    return { ok: false, error: { code: verdict.code, message: verdict.message } };
  }

  return {
    /**
     * @param {object} request  { pluginId, kind, channel, data }
     * @param {object} event    the real ipcMain event (so replies reach the host)
     */
    async call(request, event) {
      const { pluginId, kind, channel, data } = request || {};
      const manifest = getManifest(pluginId);
      const verdict = checkChannel({ pluginId, manifest, kind, channel });
      if (!verdict.ok) return refuse(pluginId, kind, channel, verdict);

      // Second net, by *effect* rather than by name: a channel whose verb is
      // classified privilege is refused even if the crown-jewel table has never
      // heard of it (a channel added later inherits the rule for free).
      const verb = ENTRY_VERBS[channel] || TOOL_VERBS[channel];
      if (verb && effectForVerb(verb) === 'privilege') {
        return refuse(pluginId, kind, channel, {
          code: 'PLUGIN_CHANNEL_FORBIDDEN',
          message: `Plugin '${pluginId}' may not use '${channel}': it is classified as a privilege action.`,
        });
      }

      const isInvoke = kind === 'invoke';
      const handler = getHandler(isInvoke ? 'handle' : 'on', channel);
      if (!handler) {
        log.warn?.(`[plugin-rpc] ${pluginId} ${kind} ${channel} → PLUGIN_CHANNEL_UNAVAILABLE`);
        return {
          ok: false,
          error: {
            code: 'PLUGIN_CHANNEL_UNAVAILABLE',
            message: `Nothing is listening on '${channel}' right now.`,
          },
        };
      }

      try {
        // The plugin's event is a narrow stand-in: replies must go to the host
        // frame (which forwards them into the iframe), and a plugin must not be
        // able to answer on its own, so no `returnValue` and no `reply` escape.
        const forwarded = {
          sender: event && event.sender,
          senderFrame: event && event.senderFrame,
          processId: event && event.processId,
          frameId: event && event.frameId,
          reply: typeof event?.reply === 'function' ? event.reply.bind(event) : () => {},
        };
        const result = await handler(forwarded, data);
        if (isInvoke) return { ok: true, data: result === undefined ? null : result };
        return { ok: true, data: null };
      } catch (err) {
        log.warn?.(`[plugin-rpc] ${pluginId} ${channel} threw: ${err && err.message}`);
        return {
          ok: false,
          error: {
            code: (err && err.code) || 'PLUGIN_CALL_FAILED',
            message: (err && err.message) || String(err),
          },
        };
      }
    },
  };
}

/**
 * Register the two electron-facing handlers.
 *
 * `installIpcAudit()` must already be installed: it is what gives these calls
 * an ingress/result pair with `caller: plugin:<id>`, and it is what the handler
 * lookup reads from.
 */
function initPluginRpc(ipcMain, { log = console, getManifest, onDeny } = {}) {
  const rpc = createPluginRpc({
    getManifest,
    onDeny,
    getHandler: (kind, channel) => getRegisteredHandler(ipcMain, kind, channel),
    log,
  });

  ipcMain.handle('plugins.rpc', (event, request) => rpc.call(request, event));
  ipcMain.on('plugins.rpcSend', (event, request) => { rpc.call(request, event); });

  log.info?.('[plugin-rpc] plugin IPC gate installed (invoke + send)');
  return rpc;
}

module.exports = { initPluginRpc, createPluginRpc, readExternalManifest, PLUGIN_ID_RE };
