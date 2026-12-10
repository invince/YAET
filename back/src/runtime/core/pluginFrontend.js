/**
 * Reads an external plugin's frontend code, hash-verified against the pin taken
 * at enable time.
 *
 * Extracted from `adapter/ipc/pluginHandler.js` when the plugin frame moved from
 * `srcdoc` (inline scripts, blocked by the app CSP) to a `yaet-plugin://` URL
 * served from main: two callers now need the same "resolve, contain, verify"
 * sequence, and two copies would drift.
 *
 * Returns `{ok: true, code}` or `{ok: false, reason, ...}`:
 *   'bad-id'    — id is not `[A-Za-z0-9_-]{1,64}`
 *   'unknown'   — id is not a discovered plugin
 *   'missing'   — no frontend/index.js on disk
 *   'mismatch'  — the pin disagrees with the file (tampered, or edited in place)
 */
const fs = require('fs');
const path = require('path');
const { getAppConfigPath } = require('../services/envConfig');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function frontendPath(pluginId) {
  const baseDir = path.resolve(getAppConfigPath(), 'plugins');
  return { baseDir, filePath: path.join(baseDir, pluginId, 'frontend', 'index.js') };
}

function readVerifiedFrontend(pluginManager, pluginId, log) {
  const id = String(pluginId || '');
  if (!ID_RE.test(id)) {
    log && log.warn(`Rejected suspicious plugin id: ${id}`);
    return { ok: false, reason: 'bad-id' };
  }

  const known = new Set((pluginManager.getPluginList() || []).map((p) => p && p.id));
  if (!known.has(id)) {
    log && log.warn(`Rejected unknown plugin id: ${id}`);
    return { ok: false, reason: 'unknown' };
  }

  const { baseDir, filePath } = frontendPath(id);
  const resolved = path.resolve(filePath);
  // Containment: the id is charset-checked, but resolve anyway so a future change
  // to the id rule cannot turn into a path escape.
  if (resolved !== filePath || !resolved.startsWith(baseDir + path.sep)) {
    log && log.warn(`Rejected escaping plugin path: ${id}`);
    return { ok: false, reason: 'bad-id' };
  }
  if (!fs.existsSync(resolved)) return { ok: false, reason: 'missing' };

  const code = fs.readFileSync(resolved, 'utf-8');
  const verdict = pluginManager.verifyFrontendCode(id, code);
  if (verdict.ok) return { ok: true, code, hash: verdict.actual };

  if (verdict.reason === 'mismatch') {
    log && log.error(
      `Refused to serve tampered frontend for "${id}" `
      + `(pinned ${String(verdict.expected).slice(0, 12)}…, on disk ${String(verdict.actual).slice(0, 12)}…). `
      + 'Disable and re-enable the plugin to accept the current code.',
    );
    return { ok: false, reason: 'mismatch' };
  }

  // Enabled before hashes were pinned: trust on first read, then hold the line.
  pluginManager.setCodeHash(id, pluginManager.constructor.hashCode(code));
  log && log.warn(`No pinned hash for "${id}" — pinned on first read (unverified).`);
  return { ok: true, code, pinned: true };
}

module.exports = { readVerifiedFrontend };
