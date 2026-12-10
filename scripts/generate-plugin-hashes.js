#!/usr/bin/env node
/**
 * Regenerate `plugins/manifest-hashes.json` from the bundled plugin manifests.
 *
 * The runtime verifies each bundled plugin's manifest against this file
 * (`PluginHost._verifyManifestIntegrity`) and logs "possible tampering" when an
 * entry does not match. Hand-maintaining the file is what let it drift: a
 * manifest changed, nobody re-ran anything, and every released build warned
 * about its own binary.
 *
 * The hash comes from `back/src/runtime/core/manifestHash.js` — the same module
 * the runtime uses — so this can never disagree with the verifier.
 *
 * Usage:
 *   node scripts/generate-plugin-hashes.js           # write the file
 *   node scripts/generate-plugin-hashes.js --check   # exit 1 if it is stale
 */
const fs = require('node:fs');
const path = require('node:path');
const { manifestHash } = require('../back/src/runtime/core/manifestHash');

const ROOT = path.resolve(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const OUT_FILE = path.join(PLUGINS_DIR, 'manifest-hashes.json');

function readManifests() {
  const hashes = {};
  const entries = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(PLUGINS_DIR, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      console.error(`[plugin-hashes] ${entry.name}: unreadable manifest.json — ${err.message}`);
      process.exitCode = 1;
      continue;
    }
    const id = manifest.id || entry.name;
    hashes[id] = manifestHash(manifest);
  }
  return hashes;
}

function main() {
  const check = process.argv.includes('--check');
  const hashes = readManifests();
  const sortKeys = (obj) => Object.keys(obj).sort().reduce((out, k) => (out[k] = obj[k], out), {});
  const serialised = `${JSON.stringify(sortKeys(hashes), null, 2)}\n`;
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';

  if (check) {
    if (current !== serialised) {
      console.error('[plugin-hashes] plugins/manifest-hashes.json is stale — run `npm run generate-plugin-hashes`');
      process.exit(1);
    }
    console.log(`[plugin-hashes] up to date (${Object.keys(hashes).length} plugins)`);
    return;
  }

  fs.writeFileSync(OUT_FILE, serialised);
  console.log(`[plugin-hashes] wrote ${path.relative(ROOT, OUT_FILE)} (${Object.keys(hashes).length} plugins)`);
}

main();
