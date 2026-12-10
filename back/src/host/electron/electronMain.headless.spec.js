/**
 * Guards the packaged headless entry points against a second bootstrap.
 *
 * `electronMain.js` intercepts `--mcp` / `--acp` before any Electron require.
 * It used to own an inline copy of the MCP startup (new MCPServer + registerAll)
 * while `adapter/mcp/index.js` owned another, and the copies drifted: the inline
 * one never loaded the policy store, so the shipped Linux/macOS binary ignored
 * `~/.yaet/policy.json` for every agent tool call while ACP and the GUI honoured
 * it. One bootstrap, or the next change lands in one copy only.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const BACK = path.join(__dirname, '..', '..');

function read(rel) {
  return fs.readFileSync(path.join(BACK, rel), 'utf8');
}

test('electronMain delegates --mcp to the CLI entry instead of bootstrapping its own MCP server', () => {
  const src = read('host/electron/electronMain.js');
  assert.ok(!/new MCPServer\(/.test(src),
    'electronMain must not construct its own MCPServer — delegate to adapter/cli so policy.json and the plugin connectors are loaded');
  assert.ok(/runCommand\(\['mcp'\]\)/.test(src),
    'the --mcp block should call runCommand([\'mcp\']) on the non-Windows path');
  assert.ok(/runCommand\(\['acp'\]\)/.test(src),
    'the --acp block should call runCommand([\'acp\'])');
});

test('adapter/mcp/index.js is the only place that constructs an MCPServer', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js') || entry.name.endsWith('.spec.js')) continue;
      const src = fs.readFileSync(full, 'utf8');
      if (/new MCPServer\(/.test(src)) offenders.push(path.relative(BACK, full));
    }
  };
  walk(BACK);
  assert.deepStrictEqual(offenders, [path.join('adapter', 'mcp', 'index.js')]);
});

test('the MCP entry loads the policy store and bootstraps plugin connectors', () => {
  const src = read('adapter/mcp/index.js');
  assert.ok(/PolicyStore/.test(src) && /policyStore\.load\(\)/.test(src),
    'adapter/mcp/index.js must load policy.json — without it MCP runs the builtin rules only');
  assert.ok(/bootstrapPlugins\(/.test(src),
    'adapter/mcp/index.js must bootstrap the plugin connectors');
});

test('the yaet shim runs --mcp/--acp as pure Node and execs instead of spawning', () => {
  const repo = path.join(BACK, '..', '..');
  const shim = fs.readFileSync(path.join(repo, 'scripts', 'yaet'), 'utf8');
  assert.ok(/--mcp\|mcp/.test(shim) && /--acp\|acp/.test(shim),
    'the shim must special-case both stdio servers, not only --mcp');
  // `exec env ELECTRON_RUN_AS_NODE=1 …` replaces the shell, so the Electron
  // parent (Chromium baseline) does not stay resident under the MCP client.
  assert.ok(/exec env ELECTRON_RUN_AS_NODE=1/.test(shim),
    'the shim must exec into pure Node — spawning keeps the Chromium parent alive and costs more than in-process');
});

test('install.sh inline shim stays in sync with scripts/yaet', () => {
  const repo = path.join(BACK, '..', '..');
  const shim = fs.readFileSync(path.join(repo, 'scripts', 'yaet'), 'utf8');
  const install = fs.readFileSync(path.join(repo, 'install.sh'), 'utf8');
  const marker = 'cat > "$HOME/.local/bin/yaet" <<\'EOF\'';
  const start = install.indexOf(marker);
  assert.ok(start !== -1, 'install.sh must inline the yaet shim');
  const body = install.slice(start + marker.length);
  const end = body.indexOf('\nEOF');
  const inline = body.slice(0, end);
  const tail = (src) => src.slice(src.indexOf('set -u')).trim();
  assert.strictEqual(tail(inline), tail(shim),
    'the install.sh shim body drifted from scripts/yaet — update both together');
});
