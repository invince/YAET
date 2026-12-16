/**
 * Encrypted settings backup archive (roadmap E4).
 *
 * The stores are already ciphertext on disk (master-key envelope), so the
 * archive is "encrypted" by containing them as-is inside a zip: no plaintext
 * ever leaves the machine, and a restore is only useful with the same master
 * key. This module owns the archive logic so the Electron IPC adapter stays a
 * thin dialog wrapper and the behaviour is unit-testable without Electron.
 */
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

// Sync item name (as shown in the Setting Sync page) -> local JSON file.
// Deliberately NOT here: policy.json / policy.grants.json (machine-local by
// rule) and known_hosts (host identity, not user settings).
const BACKUP_ITEM_FILES = Object.freeze({
  setting: 'settings.json',
  profile: 'profiles.json',
  secret: 'secrets.json',
  proxy: 'proxies.json',
  tunnel: 'tunnels.json',
});

/** Max bytes accepted for one entry and for the whole restore (zip-bomb guard). */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20;

function allowedFileNames() {
  return new Set(Object.values(BACKUP_ITEM_FILES));
}

/** Read the selected stores that exist on disk, as [{name, data}]. */
function collectFiles(configDir, items) {
  const wanted = [];
  for (const item of items || []) {
    const file = BACKUP_ITEM_FILES[String(item).toLowerCase()];
    if (file && !wanted.includes(file)) wanted.push(file);
  }
  const entries = [];
  for (const name of wanted) {
    const abs = path.join(configDir, name);
    if (!fs.existsSync(abs)) continue;
    entries.push({ name, data: fs.readFileSync(abs) });
  }
  return entries;
}

async function buildArchive(entries) {
  const zip = new JSZip();
  for (const { name, data } of entries) zip.file(name, data);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function stampFor(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/**
 * Write the archive's entries back into `configDir`.
 *
 * Only the known store file names are accepted, and an entry must be a bare
 * file name (`name === basename(name)`) - a zip entry like `../../x` or
 * `sub/x.json` is skipped, never joined into a path. Existing files are copied
 * to `restore-backup-<stamp>/` first, so a restore is itself undoable.
 */
async function restoreArchive(buffer, configDir, { now = new Date() } = {}) {
  const zip = await JSZip.loadAsync(buffer);
  const allowed = allowedFileNames();
  const entries = Object.entries(zip.files).filter(([, entry]) => !entry.dir);

  const restored = [];
  const skipped = [];
  const backupDir = path.join(configDir, `restore-backup-${stampFor(now)}`);
  let total = 0;

  for (const [name, entry] of entries) {
    if (restored.length + skipped.length >= MAX_ENTRIES) {
      skipped.push(name);
      continue;
    }
    const base = path.basename(name);
    if (name !== base || !allowed.has(base)) {
      skipped.push(name);
      continue;
    }
    const data = await entry.async('nodebuffer');
    if (data.length > MAX_ENTRY_BYTES || total + data.length > MAX_TOTAL_BYTES) {
      skipped.push(name);
      continue;
    }
    total += data.length;

    const target = path.join(configDir, base);
    if (fs.existsSync(target)) {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.copyFileSync(target, path.join(backupDir, base));
    }
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(target, data);
    restored.push(base);
  }

  return {
    restored,
    skipped,
    backupDir: fs.existsSync(backupDir) ? backupDir : null,
  };
}

module.exports = {
  BACKUP_ITEM_FILES,
  allowedFileNames,
  collectFiles,
  buildArchive,
  restoreArchive,
  stampFor,
};
