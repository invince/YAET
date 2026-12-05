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


// ── Phase 4 guards for the layers around runtime/ ────────────────────────
const { execSync } = require('node:child_process');

const REPO = path.join(__dirname, '..', '..', '..');

function grep(pattern, paths) {
  try {
    return execSync(`grep -rnE ${JSON.stringify(pattern)} ${paths} --include=*.js | grep -v spec || true`,
      { cwd: REPO, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

describe('layer guards', () => {
  it('adapter/ipc and adapter/cli never import runtime/tools', () => {
    const hits = grep('runtime/tools', 'back/src/adapter/ipc back/src/adapter/cli');
    assert.equal(hits, '', `adapter transport must go through ops:\n${hits}`);
  });

  it('plugins only depend on the public runtime contract (interfaces/)', () => {
    // Allowed: runtime/interfaces/* (the declared plugin contract).
    // Everything else under runtime/** is internal implementation.
    // Known debt is listed explicitly so new violations fail while the existing
    // ones stay visible; each entry must be replaced by ctx injection.
    // Ratchet: today's inventory of runtime-internal imports from plugins.
    // Tracked as GitHub issues #269-#273 (one per entry); delete an entry here
    // when its issue is closed.
    // Every entry must eventually be replaced by ctx injection; the guard fails
    // when a NEW internal import appears.
    const KNOWN_DEBT = [
      'plugins/scp-file-explorer/backend/scp.js:runtime/exec/pathUtil',
      'plugins/ssh-terminal/backend/ssh.connector.js:runtime/services/proxyService',
      'plugins/ssh-terminal/backend/ssh.connector.js:runtime/services/knownHostsService',
      'plugins/ssh-terminal/backend/ssh.connector.js:runtime/exec/outputCapture',
      'plugins/telnet-terminal/backend/telnet.connector.js:runtime/services/proxyService',
    ];
    const hits = grep("require\\(['\"][^'\"]*back/src/runtime/", 'plugins/*/backend ext-plugins-example/*/backend')
      .split('\n')
      .filter(Boolean)
      .filter((line) => !/runtime\/interfaces\//.test(line))
      .filter((line) => {
        const file = line.split(':')[0];
        return !KNOWN_DEBT.some((d) => {
          const [f, mod] = d.split(':');
          return line.startsWith(file === file && d.startsWith(f) ? f : '\u0000') && line.includes(mod);
        });
      });
    assert.deepEqual(hits, [], `plugins must not import runtime internals:\n${hits.join('\n')}`);
  });
});
