/**
 * Unit tests for the example-plugin copy helper.
 *
 * The interesting case (source inside app.asar) only exists in a packaged
 * build, but the helper's contract is the same: walk the tree with the
 * asar-aware fs calls instead of fs.cpSync. A normal temp tree proves the walk
 * preserves structure, bytes and nested directories.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { copyDirRecursive } = require('./pluginHandler');

test('copies a nested plugin tree with identical bytes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-plugin-copy-'));
  try {
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'frontend'), { recursive: true });
    fs.mkdirSync(path.join(src, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(src, 'manifest.json'), '{"id":"x"}\n');
    fs.writeFileSync(path.join(src, 'frontend', 'index.js'), 'customElements.define("x-form", class extends HTMLElement {});\n');
    fs.writeFileSync(path.join(src, 'backend', 'index.js'), Buffer.from([0, 1, 2, 3]));

    const dest = path.join(root, 'dest', 'x');
    copyDirRecursive(src, dest);

    assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), '{"id":"x"}\n');
    assert.equal(
      fs.readFileSync(path.join(dest, 'frontend', 'index.js'), 'utf8'),
      'customElements.define("x-form", class extends HTMLElement {});\n',
    );
    assert.deepEqual(fs.readFileSync(path.join(dest, 'backend', 'index.js')), Buffer.from([0, 1, 2, 3]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('overwrites an existing destination file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-plugin-copy-'));
  try {
    const src = path.join(root, 'src.txt');
    const dest = path.join(root, 'dest.txt');
    fs.writeFileSync(src, 'new');
    fs.writeFileSync(dest, 'old-and-longer');

    copyDirRecursive(src, dest);

    assert.equal(fs.readFileSync(dest, 'utf8'), 'new');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
