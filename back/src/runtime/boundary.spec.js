/**
 * Runtime boundary guard: back/src/runtime must stay pure Node.
 * No Electron, no electron-log, no imports of the host/ or adapter/ layers.
 * Run: node --test back/src/runtime/boundary.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RUNTIME_DIR = __dirname;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.spec.js')) {
      out.push(full);
    }
  }
  return out;
}

const files = walk(RUNTIME_DIR);
const rel = (f) => path.relative(RUNTIME_DIR, f);

const FORBIDDEN = [
  {
    name: 'electron require',
    re: /require\(\s*['"]electron['"]\s*\)/,
  },
  {
    name: 'electron ESM import',
    re: /from\s+['"]electron['"]/,
  },
  {
    name: 'electron-log',
    re: /require\(\s*['"]electron-log['"]\s*\)/,
  },
  {
    name: 'host layer import',
    re: /(?:require\(\s*|from\s+)['"][^'"]*\/host\//,
  },
  {
    name: 'adapter layer import',
    re: /(?:require\(\s*|from\s+)['"][^'"]*\/adapter\//,
  },
  {
    name: 'plugin implementation import',
    re: /(?:require\(\s*|from\s+)['"][^'"]*\/plugins\//,
  },
];

describe('runtime boundary', () => {
  it('scans a non-trivial number of runtime files', () => {
    assert.ok(files.length > 20, `only scanned ${files.length} files`);
  });

  for (const rule of FORBIDDEN) {
    it(`has no ${rule.name}`, () => {
      const offenders = files.filter(f => rule.re.test(fs.readFileSync(f, 'utf8')));
      assert.deepEqual(
        offenders.map(rel),
        [],
        `${rule.name} found in: ${offenders.map(rel).join(', ')}`,
      );
    });
  }
});
