/**
 * Canonical serialisation for plugin manifests, and the digest derived from it.
 *
 * A manifest hash must depend on the manifest's *content* and nothing else:
 * not on key order (a JSON round-trip through any tool reorders keys), and not
 * on where a field sits. This module is the single implementation used by the
 * runtime (`pluginHost._computeManifestHash`) and by
 * `scripts/generate-plugin-hashes.js`, so a hash written at build time is
 * verifiable at run time by construction.
 *
 * History: this used to be `JSON.stringify(clean, Object.keys(clean).sort())`.
 * An array replacer is a *property whitelist applied at every depth*, not a key
 * sort, so every nested key whose name was not also a top-level key
 * (`backend.entry`, `frontend.entry`, `ipcChannels.invoke`, …) was dropped from
 * the hashed text, and nested key order was never normalised.
 */
const crypto = require('node:crypto');

const EXCLUDED_KEYS = new Set(['_hash', '_hmac']);

/**
 * Deterministic JSON: object keys sorted at every depth, `undefined` members
 * dropped the way `JSON.stringify` drops them, arrays kept in order.
 */
function stableStringify(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const encoded = stableStringify(item);
      return encoded === undefined ? 'null' : encoded;
    });
    return `[${items.join(',')}]`;
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    if (EXCLUDED_KEYS.has(key)) continue;
    const encoded = stableStringify(value[key]);
    if (encoded === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}

/** sha256 of the canonical form of a manifest (minus its own hash fields). */
function manifestHash(manifest) {
  const content = stableStringify(manifest || {});
  return crypto.createHash('sha256').update(content === undefined ? '{}' : content).digest('hex');
}

/** HMAC-SHA256 of the canonical form of a manifest. */
function manifestHmac(manifest, key) {
  const content = stableStringify(manifest || {});
  return crypto.createHmac('sha256', key)
    .update(content === undefined ? '{}' : content)
    .digest('hex');
}

module.exports = { stableStringify, manifestHash, manifestHmac };
