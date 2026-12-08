/**
 * The `yaet-plugin://` protocol: where a plugin's frontend actually runs.
 *
 * Why not `srcdoc` (the previous approach): a srcdoc document inherits the app's
 * CSP, which has no `'unsafe-inline'`, so the three inline scripts (token, plugin
 * bundle, frame client) were all blocked and every external plugin frame died
 * before it could report ready — the "Plugin could not start" panel. Putting the
 * bundle in a `blob:` URL does not help either: the blob belongs to the app's
 * origin, which the sandboxed frame cannot read.
 *
 * So each plugin gets a real origin instead: `yaet-plugin://<pluginId>`. The frame
 * is still `sandbox="allow-scripts allow-same-origin"` — scripts and its own
 * storage work, but it is a different origin from the app, so `window.parent`
 * stays unreadable and no preload bridge is exposed in subframes. Verified:
 *
 *   sandbox="allow-scripts"               → scripts from a custom scheme do not run
 *   sandbox="allow-scripts allow-same-origin" → run; parent DOM blocked; no bridge
 *
 * The app CSP needs `frame-src 'self' yaet-plugin:` (see front/src/index.html).
 *
 * Path layout, per issued session:
 *   /<token>/index.html   shell (own CSP: script-src 'self')
 *   /<token>/client.js    the frame client (runtime/plugin-frame/client.js)
 *   /<token>/plugin.js    the plugin bundle, hash-verified on every request
 *
 * `<token>` is random per attach and maps to exactly one plugin id, so one plugin
 * cannot load another's bundle even though `<script src>` is not CORS-gated.
 */
const { protocol } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readVerifiedFrontend } = require('../../runtime/core/pluginFrontend');

const SCHEME = 'yaet-plugin';
const CLIENT_FILE = path.join(__dirname, '..', '..', 'runtime', 'plugin-frame', 'client.js');

/** token -> pluginId. Small and bounded: entries are dropped oldest-first. */
const sessions = new Map();
const MAX_SESSIONS = 200;

let schemeRegistered = false;
let handled = false;

/** Must run before `app.whenReady()` resolves. */
function registerPluginScheme() {
  if (schemeRegistered) return;
  schemeRegistered = true;
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: false,
        corsEnabled: false,
        allowServiceWorkers: false,
      },
    },
  ]);
}

function issueFrameUrl(pluginId) {
  const token = crypto.randomBytes(16).toString('hex');
  sessions.set(token, pluginId);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    sessions.delete(oldest);
  }
  return { url: `${SCHEME}://${pluginId}/${token}/index.html`, token };
}

const SHELL = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob: 'self'; font-src data:; connect-src ws://localhost:* ws://127.0.0.1:*">
<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}</style>
</head><body>
<script src="./plugin.js"></script>
<script src="./client.js"></script>
</body></html>`;

const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
};

function notFound() {
  return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
}

/**
 * @param {{pluginManager: object, log: object, ipcMain?: object}} deps
 */
function initPluginProtocol({ pluginManager, log, ipcMain }) {
  if (!handled) {
    handled = true;
    protocol.handle(SCHEME, (request) => {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return notFound();
      }
      const pluginId = url.hostname;
      const parts = url.pathname.split('/').filter(Boolean);
      const [token, file] = parts;
      if (!token || !file) return notFound();
      // The token must exist and belong to this host: a plugin cannot read
      // another plugin's code, and a guessed URL is worthless.
      if (sessions.get(token) !== pluginId) return notFound();

      if (file === 'index.html') {
        return new Response(SHELL, { headers: { 'content-type': TYPES.html } });
      }
      if (file === 'client.js') {
        try {
          const code = fs.readFileSync(CLIENT_FILE, 'utf-8');
          return new Response(code, { headers: { 'content-type': TYPES.js } });
        } catch (err) {
          log && log.error(`[PluginProtocol] client.js unreadable: ${err.message}`);
          return notFound();
        }
      }
      if (file === 'plugin.js') {
        const read = readVerifiedFrontend(pluginManager, pluginId, log);
        if (!read.ok) {
          log && log.warn(`[PluginProtocol] refusing bundle for "${pluginId}": ${read.reason}`);
          return notFound();
        }
        return new Response(read.code, { headers: { 'content-type': TYPES.js } });
      }
      return notFound();
    });
  }

  if (ipcMain) {
    // The renderer never sees plugin code any more — only a URL it may frame.
    ipcMain.handle('plugins.frameSession', (event, pluginId) => {
      const id = String(pluginId || '');
      const known = new Set((pluginManager.getPluginList() || []).map((p) => p && p.id));
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !known.has(id)) {
        log && log.warn(`[PluginProtocol] refused frame session for unknown id: ${id}`);
        return null;
      }
      return issueFrameUrl(id);
    });
  }

  return { issueFrameUrl };
}

module.exports = { SCHEME, registerPluginScheme, initPluginProtocol, issueFrameUrl };
