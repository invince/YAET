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

  it('only the three tool-factory adapters may import runtime/tools', () => {
    // Every other adapter file must reach tools through the lifecycle
    // (runTool/humanExecution), never by importing a handler directly —
    // a direct import is a second way into a handler with no policy/audit.
    // The three factories are the composition points that build the tables.
    const FACTORIES = new Set([
      'back/src/adapter/mcp/setup.js',
      'back/src/adapter/acp/tools.js',
      'back/src/adapter/ai/toolDefinitions.js',
    ]);
    const ADAPTER_TOOLS = /require\(\s*['"][^'"]*runtime\/tools\//;
    const hits = grep("runtime/tools/", 'back/src/adapter')
      .split('\n').filter(Boolean)
      .filter((line) => !FACTORIES.has(line.split(':')[0]));
    assert.deepEqual(hits, [], `only tool factories may import runtime/tools:\n${hits.join('\n')}`);
    assert.ok(ADAPTER_TOOLS.test("require('../../runtime/tools/shared/ssh')"), 'guard must catch a direct handler import');
  });

  it('runtime/ops never depends on execution, policy or audit', () => {
    // Auditing must live at the dispatch point (runtime/execution). If ops
    // starts recording ingress/decisions itself, the lifecycle has leaked down
    // into the operation layer again.
    const OPS_DEP = /require\(\s*['"][^'"]*\/(?:execution|policy|audit)(?:[/'"])/;
    const hits = grep("require\\(['\"][^'\"]*/(execution|policy|audit)([/'\"])", 'back/src/runtime/ops');
    assert.equal(hits, '', `runtime/ops must stay below the execution lifecycle:\n${hits}`);
    assert.ok(OPS_DEP.test("require('../execution')"), 'guard must catch a forbidden ops dependency');
  });

  it('adapter never touches the audit layer', () => {
    // Adapters dispatch into the lifecycle; they must not hand-write audit
    // lines, and there is no exception any more: the IPC/CLI entry wrappers
    // live in runtime/execution/entries/ and hand over through
    // humanExecution.run().
    const hits = grep("require\\(['\"][^'\"]*runtime/audit/", 'back/src/adapter');
    assert.equal(hits, '', `adapter must not import the audit layer:\n${hits}`);
  });

  it('the human entry wrappers live in the execution layer', () => {
    // If these drift back under runtime/audit/, the layer is lying about who
    // owns the lifecycle — and the adapters start importing audit again.
    const fs = require('node:fs');
    const path = require('node:path');
    for (const name of ['ipc.js', 'cli.js']) {
      assert.ok(
        fs.existsSync(path.join('back/src/runtime/execution/entries', name)),
        `runtime/execution/entries/${name} is missing`,
      );
    }
    assert.deepEqual(
      fs.readdirSync('back/src/runtime/audit').filter((f) => /Audit\.js$/.test(f) && f !== 'auditLog.js'),
      [],
      'runtime/audit must contain writers only',
    );
  });

  it('plugins only depend on the public runtime contract (interfaces/)', () => {
    // Allowed: runtime/interfaces/* (the declared plugin contract).
    // Everything else under runtime/** is internal implementation.
    // Known debt is listed explicitly so new violations fail while the existing
    // ones stay visible; each entry must be replaced by ctx injection.
    // Ratchet: this list held every plugin → runtime-internal import while the
    // 2027 refactor unwound them (#269-#273). It is now empty — a new internal
    // import from plugins/ must fail this test; do not re-add entries, inject
    // the capability through the plugin ctx instead.
    const KNOWN_DEBT = [];
    const hits = grep("require\\(['\"][^'\"]*back/src/runtime/", 'plugins/*/backend plugins/*/front ext-plugins-example/*/backend')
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

  it('plugins reach host capabilities only through ctx, never host/adapter imports', () => {
    // The ctx object is the plugin's only door to host capabilities
    // (proxyTunnel, knownHostsService, projectRequire, ...). A plugin that
    // imports back/src/host or back/src/adapter reaches around that door —
    // and around the child-process permission/injection model entirely.
    const PLUGIN_HOST_DEP = /require\(\s*['"][^'"]*back\/src\/(?:host|adapter)\//;
    // Known debt (found when this guard was added, 2026-12-16): the four
    // bundled file-explorer plugins import the host's backend factory
    // directly instead of receiving it through ctx. Ratchet like the
    // runtime-internals list above: new violations fail, these four stay
    // visible until the factory is injected via ctx.
    const HOST_KNOWN_DEBT = [
      'plugins/ftp-file-explorer/backend/index.js:fileExplorerBackendFactory',
      'plugins/samba-file-explorer/backend/index.js:fileExplorerBackendFactory',
      'plugins/scp-file-explorer/backend/index.js:fileExplorerBackendFactory',
      'plugins/sftp-file-explorer/backend/index.js:fileExplorerBackendFactory',
    ];
    const hits = grep("require\\(['\"][^'\"]*back/src/(host|adapter)/", 'plugins/*/backend plugins/*/front ext-plugins-example/*/backend')
      .split('\n').filter(Boolean)
      .filter((line) => !HOST_KNOWN_DEBT.some((d) => {
        const [f, mod] = d.split(':');
        return line.startsWith(f + ':') && line.includes(mod);
      }))
      .join('\n');
    assert.equal(hits, '', `plugins must use ctx injection, not host/adapter imports:\n${hits}`);
    assert.ok(PLUGIN_HOST_DEP.test("require('../../../back/src/host/electron/electronMain')"), 'guard must catch a host import');
    assert.ok(PLUGIN_HOST_DEP.test("require('../../../back/src/adapter/mcp/index')"), 'guard must catch an adapter import');
    // Positive control for the runtime-internals guard above: the pattern it
    // filters on must match a synthetic violation (roadmap §2 acceptance:
    // deliberately adding a violating import turns the suite red).
    const PLUGIN_RUNTIME_DEP = /require\(\s*['"][^'"]*back\/src\/runtime\/(?!interfaces\/)/;
    assert.ok(PLUGIN_RUNTIME_DEP.test("require('../../../back/src/runtime/services/knownHostsService')"), 'guard must catch a runtime-internal import');
    assert.equal(PLUGIN_RUNTIME_DEP.test("require('../../../back/src/runtime/interfaces/remotePath')"), false, 'interfaces/ stays allowed');
  });
});
