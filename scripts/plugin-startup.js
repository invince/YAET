#!/usr/bin/env node
/**
 * Startup, ready and memory baseline for the real bundled plugins (#318).
 *
 * Unlike scripts/bench/plugin-runtime.js (#312), this does not measure
 * throughput or frame latency. It answers:
 *
 *   - do all 10 real bundled backends actually become ready?
 *   - are every manifest-declared IPC route and connector type registered?
 *   - do the GUI entry (PluginManager.loadAll) and the headless entry
 *     (bootstrapPlugins) take the same lazy path?
 *   - what does a cold first need, a hot repeat, and the resident memory cost?
 *
 * Usage:
 *   node scripts/plugin-startup.js                 # both entries, human table
 *   node scripts/plugin-startup.js --entry gui
 *   node scripts/plugin-startup.js --json          # machine-readable result
 *   node scripts/plugin-startup.js --out FILE
 *   node scripts/plugin-startup.js --self-test     # prove the validator goes red
 *
 * No numbers are gated here: cold/hot timings and RSS/PSS are environment
 * dependent. A missing plugin, a plugin that never becomes ready, or a route /
 * connector that failed to register is a hard failure (exit 1).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const express = require('express');
const { PluginManager } = require('../back/src/runtime/core/pluginHost');
const registry = require('../back/src/runtime/connectors/registry');
const { bootstrapPlugins } = require('../back/src/host/plugins/loader');
const { listRegisteredRoutes } = require('../back/src/runtime/core/pluginRuntime/expressBridge');

const REPO = path.join(__dirname, '..');
const BUNDLED = path.join(REPO, 'plugins');
// A minimum, not an equality: adding an 11th bundled plugin must not turn this
// job red. The per-plugin expectations below are derived from the real directory.
const MIN_EXPECTED_PLUGINS = 10;
// RDP is a desktop with no runtime factory at all: its session is bound to a
// renderer IPC channel, so it legitimately registers no connector type. Every
// other bundled plugin owns its profile type in the connector registry.
const IPC_ONLY_PLUGINS = new Set(['rdp-remote-desktop']);

function parseArgs(argv) {
  const opts = { entry: 'both', json: false, out: null, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--entry') opts.entry = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--self-test') opts.selfTest = true;
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!['both', 'gui', 'headless'].includes(opts.entry)) throw new Error(`bad --entry: ${opts.entry}`);
  return opts;
}

function bundledPlugins() {
  return fs.readdirSync(BUNDLED, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const manifestPath = path.join(BUNDLED, e.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) return null;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        return manifest.enabled === false ? null : { id: manifest.id, manifest };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function makeLog() {
  const lines = [];
  const record = (level) => (...parts) => lines.push(`${level} ${parts.join(' ')}`);
  return {
    lines,
    text: () => lines.join('\n'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
}

function makeIpc() {
  const handlers = new Map();
  const listeners = new Map();
  const set = (channel) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    return listeners.get(channel);
  };
  return {
    handlers,
    listeners,
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error(`handler already registered for ${channel}`);
      handlers.set(channel, fn);
    },
    on(channel, fn) { set(channel).add(fn); },
    once(channel, fn) { set(channel).add(fn); },
    removeHandler(channel) { handlers.delete(channel); },
    removeListener(channel, fn) { set(channel).delete(fn); },
    removeAllListeners(channel) { listeners.delete(channel); },
    listenerCount(channel) { return (listeners.get(channel) || new Set()).size; },
  };
}

function context(log, expressApp) {
  return {
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => null,
    runtimeAPI: () => ({
      registerConnector() {},
      registerConfigResolver() {},
      createConnector: () => ({ connect: async () => {}, close: async () => {} }),
    }),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({ secrets: [] }),
    expressApp: () => expressApp,
    settings: () => ({}),
  };
}

function readMemory(pid) {
  if (process.platform !== 'linux' || !pid) return { rssKb: null, pssKb: null };
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = /VmRSS:\s+(\d+)/.exec(status);
    let pss = null;
    try {
      const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      const m = /^Pss:\s+(\d+)/m.exec(rollup);
      if (m) pss = Number(m[1]);
    } catch {}
    return { rssKb: rss ? Number(rss[1]) : null, pssKb: pss };
  } catch {
    return { rssKb: null, pssKb: null };
  }
}

function readyCount(log, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (log.text().match(new RegExp(`\\[pluginRuntime\\] ${escaped} ready \\(pid`, 'g')) || []).length;
}

/**
 * A failing start used to surface as `plugin-startup: boom` with the backend's
 * own messages thrown away. Attach the lines that explain it.
 */
function withDiagnostics(entry, err, log) {
  const interesting = log.lines
    .filter((line) => /error|refused|TIMEOUT|exited|failed/i.test(line))
    // The script hands the plugins a stub express app, so their route
    // registrations are refused here by design and say nothing about the plugin.
    .filter((line) => !/PLUGIN_EXPRESS_UNAVAILABLE|No express app available/.test(line))
    .slice(-8);
  const head = err.message.startsWith(`${entry}: `) ? err.message : `${entry}: ${err.message}`;
  if (!interesting.length) return new Error(head);
  return new Error(`${head}\n  plugin log (last ${interesting.length}):\n    ${interesting.join('\n    ')}`);
}

/**
 * Lines the host wrote when it refused a registration from this plugin's child.
 * A refusal means the backend asked for a channel its manifest does not declare —
 * the child then runs on without that handler, which is exactly the kind of
 * half-registered plugin this check exists to catch.
 */
function refusedLines(log, id, code) {
  if (!id) return [];
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suffix = code ? ` \\(${code}\\)` : '';
  const re = new RegExp(`\\[pluginRuntime\\] ${escaped} refused .*${suffix}`);
  return log.lines.filter((line) => re.test(line));
}

/**
 * Did the child actually register everything its manifest declares?
 *
 * Comparing the manifest against `ipc.handlers` cannot answer that: since #317
 * `loadAll()` installs a lazy placeholder for every declared channel, so the
 * handler is there before any backend has run and the comparison is a tautology
 * (measured: renaming the channel a backend registers left the old check green).
 *
 * Two signals do come from the child:
 *   - a placeholder the child never re-registers is released, so the host's
 *     `_channels` no longer lists it;
 *   - a channel the child registers that the manifest does not declare is refused
 *     (`PLUGIN_CHANNEL_DENIED`), which the log records.
 */
function registrationProblems(plugin, log, { checkInvoke = true } = {}) {
  const problems = [];
  const id = plugin.manifest && plugin.manifest.id;
  const declared = (plugin.manifest && plugin.manifest.ipc) || {};
  // Only `invoke` channels are a promise the backend must keep: the child has to
  // announce a handler for each one. `send` / `on` channels are direction-only
  // declarations — some are renderer→plugin (the backend does register them),
  // but several are plugin→renderer notifications that are sent with
  // `event.sender.send` and never registered (`session.disconnect.terminal.ssh`,
  // `ssh.hostkey.prompt`, `session.connect.rd.vnc`), so requiring them would be
  // a false positive.
  //
  // `checkInvoke: false` for the headless entry: `bootstrapPlugins({routes:false})`
  // never installs IPC, so no channel is expected to be owned there — that entry
  // proves the backend starts and registers its connector, not its routes.
  const required = checkInvoke && Array.isArray(declared.invoke) ? declared.invoke : [];
  const runtime = plugin.runtime;
  const owned = runtime && runtime._channels instanceof Map ? new Set(runtime._channels.keys()) : null;
  if (owned === null) {
    // No IPC bookkeeping on this host at all.
    return problems;
  }
  for (const channel of required) {
    if (!owned.has(channel)) problems.push(`invoke channel not registered by the child: ${channel}`);
  }
  // An undeclared channel is refused at registration time; that is a real defect
  // on both entries. An unavailable ipc (`PLUGIN_IPC_UNAVAILABLE`) is not.
  for (const line of refusedLines(log, id, 'PLUGIN_CHANNEL_DENIED')) {
    problems.push(`child tried an undeclared channel: ${line}`);
  }
  return problems;
}

/** Validate one entry's results. Throws on the first entry with problems. */
function validate(entry, results, expected) {
  const problems = [];
  for (const { id, manifest } of expected) {
    const r = results[id];
    if (!r) { problems.push(`${id}: not started`); continue; }
    if (r.error) { problems.push(`${id}: start failed (${r.error})`); continue; }
    if (!r.ready) problems.push(`${id}: never became ready`);
    if (!r.connectorOk) problems.push(`${id}: connector ${manifest.profileType} not registered`);
    // #320: a declared expressPrefix must be backed by a real forwarder; a
    // lazy plugin that registered nothing under it would 404 forever.
    if (manifest.expressPrefix && entry === 'gui' && !r.routeOwned) {
      problems.push(`${id}: no express route registered under ${manifest.expressPrefix}`);
    }
    for (const problem of r.registrationProblems || []) problems.push(`${id}: ${problem}`);
  }
  if (expected.length < MIN_EXPECTED_PLUGINS) {
    problems.push(`expected at least ${MIN_EXPECTED_PLUGINS} bundled plugins, found ${expected.length}`);
  }
  if (problems.length) throw new Error(`${entry}: ${problems.join('; ')}`);
}

async function runGui(expected) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-startup-gui-'));
  process.env.YAET_HOME = path.join(sandbox, 'home');
  const log = makeLog();
  const ipc = makeIpc();
  const expressApp = express();
  const pm = new PluginManager(path.join(REPO, 'back'), log, {
    ipc,
    externalDir: path.join(sandbox, 'plugins'),
  });
  pm.discover();
  await pm.loadAll(context(log, expressApp));
  const preparedChildren = [...pm.plugins.values()].filter((p) => p.runtime).length;
  if (preparedChildren !== 0) throw new Error(`gui: loadAll forked ${preparedChildren} children`);

  const results = {};
  const mainPid = process.pid;
  try {
    for (const { id, manifest } of expected) {
      const plugin = pm.plugins.get(id);
      if (!plugin) { results[id] = { ready: false, connectorOk: false }; continue; }
      const coldStart = Date.now();
      try {
        await pm._ensureStarted(id);
      } catch (err) {
        results[id] = { ready: false, connectorOk: false, error: err.message };
        continue;
      }
      const coldMs = Date.now() - coldStart;
      const pid = plugin.runtime && plugin.runtime.pid;
      const hotStart = Date.now();
      await pm._ensureStarted(id);
      const hotMs = Date.now() - hotStart;
      const prefix = manifest.expressPrefix;
      const routeOwned = !prefix || listRegisteredRoutes(expressApp).some(
        (route) => route.path === prefix || route.path.startsWith(`${prefix}/`),
      );
      results[id] = {
        ready: !!plugin.loaded && readyCount(log, id) === 1,
        pid,
        coldMs,
        hotMs,
        connectorOk: IPC_ONLY_PLUGINS.has(id)
          || (!registry.isLazy(manifest.profileType) && registry.hasConnector(manifest.profileType)),
        registrationProblems: registrationProblems(plugin, log),
        expressPrefix: prefix,
        routeOwned,
        child: readMemory(pid),
      };
    }
    validate('gui', results, expected);
    return { entry: 'gui', preparedChildren, main: readMemory(mainPid), plugins: results };
  } catch (err) {
    throw withDiagnostics('gui', err, log);
  } finally {
    await pm.stopAll();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

async function runHeadless(expected) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-startup-headless-'));
  process.env.YAET_HOME = path.join(sandbox, 'home');
  registry.resetConnectors();
  const log = makeLog();
  const out = bootstrapPlugins({ ctx: { logger: log }, routes: false, externalDir: path.join(sandbox, 'plugins') });
  const pm = out.pluginManager;
  const preparedChildren = [...pm.plugins.values()].filter((p) => p.runtime).length;
  if (preparedChildren !== 0) throw new Error(`headless: bootstrap forked ${preparedChildren} children`);

  const results = {};
  try {
    for (const { id, manifest } of expected) {
      const plugin = pm.plugins.get(id);
      if (!plugin) { results[id] = { ready: false, connectorOk: false }; continue; }
      const coldStart = Date.now();
      try {
        if (IPC_ONLY_PLUGINS.has(id)) {
          // No connector factory exists to trigger; the backend is still real.
          await pm._ensureStarted(id);
        } else {
          const session = registry.createConnector(manifest.profileType, log, {});
          try {
            // A deliberately missing method: it starts the backend, then the
            // connector contract refuses instead of answering undefined.
            await session.__startupProbe__();
          } catch (err) {
            if (err.code !== 'CONNECTOR_METHOD_MISSING') throw err;
          }
        }
      } catch (err) {
        results[id] = { ready: false, connectorOk: false, error: err.message };
        continue;
      }
      const coldMs = Date.now() - coldStart;
      const hotStart = Date.now();
      await pm._ensureStarted(id);
      const hotMs = Date.now() - hotStart;
      results[id] = {
        ready: !!plugin.loaded && readyCount(log, id) === 1,
        pid: plugin.runtime && plugin.runtime.pid,
        coldMs,
        hotMs,
        connectorOk: IPC_ONLY_PLUGINS.has(id)
          || (!registry.isLazy(manifest.profileType) && registry.hasConnector(manifest.profileType)),
        registrationProblems: registrationProblems(plugin, log, { checkInvoke: false }),
        child: readMemory(plugin.runtime && plugin.runtime.pid),
      };
    }
    validate('headless', results, expected);
    return { entry: 'headless', preparedChildren, main: readMemory(process.pid), plugins: results };
  } catch (err) {
    throw withDiagnostics('headless', err, log);
  } finally {
    await pm.stopAll();
    registry.resetConnectors();
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function parseResultProblems() {
  // Self-test: the validator must reject an incomplete / unready set, and
  // accept a complete one. Proves the CI check can actually go red.
  const expected = bundledPlugins();
  const good = {};
  for (const { id, manifest } of expected) {
    good[id] = {
      ready: true, connectorOk: true, registrationProblems: [], routeOwned: true,
      pid: 1, coldMs: 1, hotMs: 0, child: {},
    };
  }
  validate('gui', good, expected);

  const missing = { ...good };
  delete missing[expected[0].id];
  let rejectedMissing = false;
  try { validate('gui', missing, expected); } catch { rejectedMissing = true; }
  if (!rejectedMissing) throw new Error('self-test: a missing plugin was accepted');

  const unready = { ...good, [expected[0].id]: { ...good[expected[0].id], ready: false } };
  let rejectedUnready = false;
  try { validate('gui', unready, expected); } catch { rejectedUnready = true; }
  if (!rejectedUnready) throw new Error('self-test: an unready plugin was accepted');

  const failedStart = { ...good, [expected[0].id]: { ...good[expected[0].id], error: 'boom' } };
  let rejectedStart = false;
  try { validate('gui', failedStart, expected); } catch { rejectedStart = true; }
  if (!rejectedStart) throw new Error('self-test: a plugin that failed to start was accepted');

  // #320: a plugin that declares expressPrefix but owns no route under it is
  // exactly the lazy-start race this check exists to catch.
  const prefixed = expected.find(({ manifest }) => manifest.expressPrefix);
  if (!prefixed) throw new Error('self-test: no bundled plugin declares expressPrefix');
  const noRoute = { ...good, [prefixed.id]: { ...good[prefixed.id], routeOwned: false } };
  let rejectedRoute = false;
  try { validate('gui', noRoute, expected); } catch { rejectedRoute = true; }
  if (!rejectedRoute) throw new Error('self-test: a plugin with expressPrefix but no registered route was accepted');

  // The route check itself, not just the validator: a manifest channel the child
  // never registered must be a problem. This is what the pre-#318 version missed
  // (it compared the manifest against the lazy placeholders built from it).
  const silent = { manifest: { id: 'probe', ipc: { invoke: ['a.b'], send: ['a.c'] } }, runtime: { _channels: new Map([['a.c', new Set(['on'])]]) } };
  const silentProblems = registrationProblems(silent, { lines: [] });
  if (!silentProblems.some((p) => p.includes('a.b'))) {
    throw new Error('self-test: a channel the child did not register was accepted');
  }
  const registered = { manifest: { id: 'probe', ipc: { invoke: ['a.b'] } }, runtime: { _channels: new Map([['a.b', new Set(['handle'])]]) } };
  if (registrationProblems(registered, { lines: [] }).length) {
    throw new Error('self-test: a fully registered plugin was rejected');
  }
  const refused = registrationProblems(
    { manifest: { id: 'probe', ipc: {} }, runtime: { _channels: new Map() } },
    { lines: ['warn [pluginRuntime] probe refused handle:a.z (PLUGIN_CHANNEL_DENIED)'] },
  );
  if (!refused.length) throw new Error('self-test: an undeclared channel the child tried to register was accepted');
}

function printHuman(report) {
  const rows = [];
  for (const entry of report.entries) {
    for (const [id, r] of Object.entries(entry.plugins)) {
      rows.push({
        entry: entry.entry,
        plugin: id,
        coldMs: r.coldMs,
        hotMs: r.hotMs,
        childRssKb: r.child && r.child.rssKb,
        childPssKb: r.child && r.child.pssKb,
      });
    }
  }
  console.log(`\nPlugin startup baseline (#318) - node ${process.version}, ${process.platform}-${process.arch}\n`);
  console.log('entry     plugin                  cold ms   hot ms   child RSS/PSS');
  for (const r of rows) {
    console.log(
      `${String(r.entry).padEnd(9)} ${String(r.plugin).padEnd(23)} `
      + `${String(r.coldMs).padStart(7)} ${String(r.hotMs).padStart(8)}   `
      + `${r.childRssKb == null ? 'n/a' : `${r.childRssKb} / ${r.childPssKb == null ? 'n/a' : r.childPssKb} KB`}`,
    );
  }
  for (const entry of report.entries) {
    const m = entry.main;
    const children = Object.values(entry.plugins);
    const sum = (key) => children.reduce((n, r) => n + ((r.child && r.child[key]) || 0), 0);
    console.log(
      `${entry.entry}: children at prepare ${entry.preparedChildren}; `
      + `main RSS/PSS ${m.rssKb == null ? 'n/a' : m.rssKb} / ${m.pssKb == null ? 'n/a' : m.pssKb} KB; `
      + `10 children RSS/PSS ${sum('rssKb')} / ${sum('pssKb')} KB`,
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) {
    parseResultProblems();
    console.log('self-test: rejects a missing plugin, an unready plugin, a failed start, a plugin with expressPrefix but no route, a channel the child never registered and an undeclared channel it tried to register');
    return;
  }

  const expected = bundledPlugins();
  const entries = [];
  if (opts.entry === 'both' || opts.entry === 'gui') entries.push(await runGui(expected));
  if (opts.entry === 'both' || opts.entry === 'headless') entries.push(await runHeadless(expected));

  const report = {
    at: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    host: os.hostname(),
    plugins: expected.map((p) => p.id),
    entries,
  };
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(`plugin-startup: ${err.message}`);
  process.exit(1);
});
