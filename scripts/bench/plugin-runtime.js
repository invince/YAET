#!/usr/bin/env node
'use strict';

/**
 * Plugin runtime performance baseline + gate (issue #312, #306 D3).
 *
 * Measures the three paths that got an IPC hop when every plugin backend moved
 * out of process (#310):
 *
 *   terminal   one session emits 10 MB of output; time first byte produced in
 *              the plugin to the last byte received by main, plus peak RSS.
 *   frame      a paced stream of small framebuffer-sized updates; per-update
 *              "produced -> main proxy emitted it" latency (p50/p95/p99).
 *   reconnect  kill the child, time until the host notices the exit, then time
 *              to boot a fresh runtime and re-register the session.
 *
 * Every metric runs twice: `subprocess` (the shipped path) and `inproc` (the
 * test-only `processRuntime: false` path). The second is the "no IPC hop"
 * baseline the issue asks for — it is the same plugin, same session code, same
 * registry, so the delta is the runtime overhead, not the workload.
 *
 * Scope note: "frame" measures the plugin-runtime hop, not RFB network or
 * canvas paint. This is deliberately not an e2e (the issue asks for a script,
 * not Playwright); end-to-end VNC painting is covered by
 * test/e2e/_17_remote_desktop.spec.ts. See https://github.com/invince/YAET/wiki/plugin-runtime-performance.
 *
 * Usage:
 *   node scripts/bench/plugin-runtime.js                 measure + gate
 *   node scripts/bench/plugin-runtime.js --json          also dump raw JSON
 *   node scripts/bench/plugin-runtime.js --update-baseline  write the baseline
 *   node scripts/bench/plugin-runtime.js --self-test-gate   prove a regression fails
 *   node scripts/bench/plugin-runtime.js --rounds 3 --bytes 10485760
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const { PluginManager } = require('../../back/src/runtime/core/pluginHost');
const { SessionRegistry } = require('../../back/src/runtime/core/sessionRegistry');
const connectors = require('../../back/src/runtime/connectors/registry');
const { resetConnectorOwners } = require('../../back/src/runtime/core/pluginRuntime/connectorBridge');

const REPO = path.join(__dirname, '..', '..');
const BASELINE_PATH = path.join(__dirname, 'plugin-runtime.baseline.json');
const PLUGIN_ID = 'bench-runtime';
const SESSION_ID = 'bench-session';

// ── CLI ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {
    rounds: 5,
    bytes: 10 * 1024 * 1024,
    chunk: 64 * 1024,
    frameCount: 120,
    frameSize: 4096,
    frameIntervalMs: 8,
    reconnectRounds: 5,
    json: false,
    out: null,
    updateBaseline: false,
    selfTestGate: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    switch (arg) {
      case '--rounds': out.rounds = Number(next()); break;
      case '--bytes': out.bytes = Number(next()); break;
      case '--chunk': out.chunk = Number(next()); break;
      case '--frame-count': out.frameCount = Number(next()); break;
      case '--frame-size': out.frameSize = Number(next()); break;
      case '--frame-interval': out.frameIntervalMs = Number(next()); break;
      case '--reconnect-rounds': out.reconnectRounds = Number(next()); break;
      case '--json': out.json = true; break;
      case '--out': out.out = next(); break;
      case '--update-baseline': out.updateBaseline = true; break;
      case '--self-test-gate': out.selfTestGate = true; break;
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function printUsage() {
  process.stdout.write(`Usage: node scripts/bench/plugin-runtime.js [options]

  --rounds N            measured rounds per metric        (default 5)
  --bytes N             terminal bytes per round          (default 10 MiB)
  --chunk N             terminal chunk size               (default 64 KiB)
  --frame-count N       frames per round                  (default 120)
  --frame-size N        bytes per frame                   (default 4096)
  --frame-interval N    ms between frames                 (default 8)
  --reconnect-rounds N  kill/respawn cycles               (default 5)
  --update-baseline     write scripts/bench/plugin-runtime.baseline.json
  --self-test-gate      feed the gate a regression and assert it fails
  --json                print the raw measurement object too
  --out FILE            write the raw measurement object to FILE
`);
}

// ── helpers ────────────────────────────────────────────────────────────
function now() {
  return performance.timeOrigin + performance.now();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function round(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(n)) return null;
  return Number(n.toFixed(digits));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeLog() {
  const errors = [];
  const noop = () => {};
  return {
    errors,
    info: noop,
    warn: noop,
    debug: noop,
    error: (...parts) => errors.push(parts.join(' ')),
  };
}

function makeFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) { handlers.set(channel, fn); },
    on() {},
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners() {},
    listenerCount() { return 0; },
  };
}

function RssPoller() {
  let peak = 0;
  let timer = null;
  return {
    start(intervalMs = 20) {
      peak = process.memoryUsage().rss;
      timer = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      return peak;
    },
    get peak() {
      return Math.max(peak, process.memoryUsage().rss);
    },
  };
}

function childPeakRssMb(pid) {
  if (!pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
    if (!match) return null;
    return round(Number(match[1]) / 1024);
  } catch {
    return null;
  }
}

async function waitFor(predicate, timeoutMs, what) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    let value;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${what || 'condition'}`);
}

// ── fixture plugin ─────────────────────────────────────────────────────
// Runs identically in the child and in the in-process path: only `ctx` is used,
// no electron import. `output` events carry a high-resolution wall-clock stamp
// in the first 8 bytes so main can measure delivery latency across processes.
const BACKEND_SOURCE = `
const { EventEmitter } = require('events');

const STAMP_BYTES = 8;
function stamp() {
  return performance.timeOrigin + performance.now();
}

function fill(size) {
  const buf = Buffer.allocUnsafe(Math.max(size, STAMP_BYTES));
  buf.fill(0x61);
  return buf;
}

class BenchSession extends EventEmitter {
  constructor() {
    super();
    this.alive = true;
  }

  isAlive() {
    return this.alive;
  }

  isConnected() {
    return this.alive;
  }

  close() {
    this.alive = false;
  }

  write(command) {
    const op = typeof command === 'object' && command !== null ? command : { op: command };
    switch (op.op) {
      case 'emit': return this._emit(op);
      case 'disconnect':
        this.alive = false;
        this.emit('disconnect', {});
        return Promise.resolve(true);
      case 'ping': return Promise.resolve({ pong: stamp() });
      default:
        return Promise.reject(new Error('unknown op: ' + op.op));
    }
  }

  async _emit(op) {
    const total = Math.max(1, op.bytes >>> 0);
    const chunk = Math.max(STAMP_BYTES, op.chunk >>> 0);
    const buf = fill(chunk);
    buf.writeDoubleLE(stamp(), 0);
    let sent = 0;
    while (sent < total) {
      const n = Math.min(chunk, total - sent);
      this.emit('output', { data: n === chunk ? buf : buf.subarray(0, n) });
      sent += n;
      if ((sent & 0x3ffff) === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return total;
  }

}

module.exports = {
  createRoutes(ctx) {
    // The real shipped VNC bridge (copied into this fixture's directory),
    // registered through the same connector RPC the bundled plugin uses.
    const { VncDesktop } = require('./vnc.connector.js');
    ctx.runtimeAPI.registerConnector(
      'BENCH_RUNTIME',
      (log, config) => new VncDesktop(log, config),
    );
    const session = new BenchSession();
    ctx.sessionRegistry.register('bench-session', 'BENCH', 'bench', session);
  },
};
`;

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-bench-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const bundledDir = path.join(root, 'app', 'plugins');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(path.join(externalDir, PLUGIN_ID, 'backend'), { recursive: true });

  fs.writeFileSync(path.join(externalDir, PLUGIN_ID, 'manifest.json'), JSON.stringify({
    id: PLUGIN_ID,
    name: 'Plugin Runtime Benchmark',
    version: '0.0.0',
    category: 'FILE_EXPLORER',
    profileType: 'BENCH_RUNTIME',
    enabled: true,
    ipc: { invoke: [], send: [], on: [] },
    dependencies: [],
  }, null, 2));
  fs.writeFileSync(path.join(externalDir, PLUGIN_ID, 'backend', 'index.js'), BACKEND_SOURCE);
  // Use the shipped VNC relay rather than a reimplementation: the frame metric
  // is supposed to measure the code that actually runs in users' sessions.
  fs.copyFileSync(
    path.join(REPO, 'plugins', 'vnc-remote-desktop', 'backend', 'vnc.connector.js'),
    path.join(externalDir, PLUGIN_ID, 'backend', 'vnc.connector.js'),
  );
  // The copied connector uses plain `require('ws')`; give it a node_modules path
  // that resolves to the repo's. Node's permission model allowlists that root.
  try {
    fs.symlinkSync(
      path.join(REPO, 'node_modules'),
      path.join(externalDir, PLUGIN_ID, 'node_modules'),
      'dir',
    );
  } catch (err) {
    throw new Error(`benchmark needs node_modules (run npm install): ${err.message}`);
  }
  fs.writeFileSync(path.join(externalDir, 'enabled.json'), JSON.stringify({ [PLUGIN_ID]: true }));

  return { root, home, appRoot, externalDir };
}

function makeContext(sessionRegistry) {
  return {
    logger: makeLog(),
    platform: {},
    terminalMap: new Map(),
    sessionRegistry,
    runtimeAPI: () => connectors,
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({ secrets: [] }),
    expressApp: () => null,
    settings: () => ({}),
  };
}

// ── boot ───────────────────────────────────────────────────────────────
async function bootManager(sandbox, mode) {
  const sessionRegistry = new SessionRegistry();
  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, {
    ipc,
    processRuntime: mode === 'subprocess',
  });
  pm.discover();
  await pm.loadAll(makeContext(sessionRegistry));
  // #317: the subprocess path is lazy; the benchmark measures a started runtime.
  if (mode === 'subprocess') await pm._ensureStarted(PLUGIN_ID);
  await waitFor(
    () => sessionRegistry.get(SESSION_ID),
    15000,
    `${mode}: session registration`,
  );
  await waitFor(
    () => connectors.hasConnector('BENCH_RUNTIME'),
    15000,
    `${mode}: connector registration`,
  );
  return {
    mode,
    pm,
    registry: sessionRegistry,
    get session() { return sessionRegistry.get(SESSION_ID).session; },
    get runtime() {
      const plugin = pm.plugins.get(PLUGIN_ID);
      return plugin ? plugin.runtime : null;
    },
    get pid() {
      const plugin = pm.plugins.get(PLUGIN_ID);
      return plugin && plugin.runtime ? plugin.runtime.pid : null;
    },
  };
}

function assertModePath(handle, session, label) {
  const remote = !!session && session.constructor && session.constructor.name === 'RemoteSession';
  if (handle.mode === 'subprocess' && !remote) {
    throw new Error(`${label}: subprocess run did not get a RemoteSession proxy`);
  }
  if (handle.mode === 'inproc' && remote) {
    throw new Error(`${label}: in-process run unexpectedly got a RemoteSession proxy`);
  }
}

// ── metric: terminal throughput ────────────────────────────────────────
async function measureTerminal(handle, opts) {
  const total = opts.bytes;
  const durations = [];
  const throughputs = [];
  const poller = RssPoller();
  const rssStart = process.memoryUsage().rss;
  poller.start();
  let childPeak = null;

  for (let roundIndex = 0; roundIndex < opts.rounds; roundIndex++) {
    const session = handle.session;
    if (!session) throw new Error('terminal: no session');
    assertModePath(handle, session, 'terminal');
    let received = 0;
    let startedAt = null;
    let lastAt = null;
    let done;
    const finished = new Promise((resolve) => { done = resolve; });

    const onOutput = (payload) => {
      const data = payload && payload.data;
      if (!Buffer.isBuffer(data)) return;
      if (startedAt === null && data.length >= 8) {
        startedAt = data.readDoubleLE(0);
      }
      received += data.length;
      lastAt = now();
      if (received >= total) done();
    };

    session.on('output', onOutput);
    try {
      const started = now();
      await session.write({ op: 'emit', bytes: total, chunk: opts.chunk });
      await Promise.race([
        finished,
        delay(30000).then(() => { throw new Error('terminal: 30s timeout'); }),
      ]);
      const elapsed = lastAt - (startedAt === null ? started : startedAt);
      durations.push(elapsed);
      throughputs.push((total / (1024 * 1024)) / (elapsed / 1000));
    } finally {
      session.off('output', onOutput);
      const entry = handle.registry.get(SESSION_ID);
      if (entry && Array.isArray(entry.buffer)) entry.buffer.length = 0;
    }

    if (modeChildPid(handle)) childPeak = childPeakRssMb(modeChildPid(handle));
  }

  const peakRss = poller.stop();
  const sortedDurations = [...durations].sort((a, b) => a - b);
  const sortedThroughput = [...throughputs].sort((a, b) => a - b);

  return {
    bytes: total,
    chunk: opts.chunk,
    rounds: durations.length,
    p50Ms: round(percentile(sortedDurations, 50)),
    p95Ms: round(percentile(sortedDurations, 95)),
    p50Mbps: round(percentile(sortedThroughput, 50)),
    p95Mbps: round(percentile(sortedThroughput, 95)),
    mainRssDeltaMb: round((peakRss - rssStart) / (1024 * 1024)),
    mainPeakRssMb: round(peakRss / (1024 * 1024)),
    childPeakRssMb: childPeak,
  };
}

function modeChildPid(handle) {
  const runtime = handle.runtime;
  return runtime ? runtime.pid : null;
}

// ── metric: VNC frame latency ──────────────────────────────────────────
// A fake RFB server in main streams timestamped frames. The *shipped* VncDesktop
// connector (copied into the fixture plugin) runs in the child for the
// subprocess mode and in main for the in-process mode, and relays those bytes
// to a WebSocket client in main. The latency is "frame produced -> WebSocket
// client sees the bytes", i.e. the relay the runtime owns.
function startVncSource({ frameSize, intervalMs }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      const timer = setInterval(() => {
        if (socket.destroyed) return;
        const frame = Buffer.alloc(frameSize, 0x5a);
        frame.writeDoubleLE(now(), 0);
        socket.write(frame);
      }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      const stop = () => clearInterval(timer);
      socket.on('close', stop);
      socket.on('end', stop);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function openWs(url, timeoutMs = 10000) {
  const { WebSocket } = require('ws');
  const ws = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`websocket open timeout: ${url}`));
    }, timeoutMs);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function measureVncFrames(handle, opts) {
  const latencies = [];
  const warmupFrames = 10;

  for (let roundIndex = 0; roundIndex < opts.rounds; roundIndex++) {
    const source = await startVncSource({
      frameSize: opts.frameSize,
      intervalMs: opts.frameIntervalMs,
    });
    const desktop = connectors.createConnector('BENCH_RUNTIME', makeLog(), {
      host: '127.0.0.1',
      port: source.port,
    });
    // Prove the metric is measuring the path it claims to measure.
    const remote = desktop && desktop.__remoteConnector === true;
    if (handle.mode === 'subprocess' && !remote) {
      throw new Error('frame: subprocess run did not get an out-of-process connector');
    }
    if (handle.mode === 'inproc' && remote) {
      throw new Error('frame: in-process run unexpectedly got a remote connector');
    }
    let ws = null;
    try {
      const { proxyPort } = await desktop.connect();
      ws = await openWs(`ws://127.0.0.1:${proxyPort}`);

      let received = 0;
      let warmup = warmupFrames;
      let done;
      const finished = new Promise((resolve) => { done = resolve; });
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length < 8) return;
        if (warmup > 0) { warmup -= 1; return; }
        latencies.push(now() - buf.readDoubleLE(0));
        received += 1;
        if (received >= opts.frameCount) done();
      });

      await Promise.race([
        finished,
        delay(30000).then(() => { throw new Error('frame: 30s timeout'); }),
      ]);
    } finally {
      if (ws) { try { ws.close(); } catch {} }
      try { await desktop.disconnect(); } catch {}
      await source.close();
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    frames: latencies.length,
    frameSize: opts.frameSize,
    intervalMs: opts.frameIntervalMs,
    warmupFrames,
    p50Ms: round(percentile(sorted, 50), 3),
    p95Ms: round(percentile(sorted, 95), 3),
    p99Ms: round(percentile(sorted, 99), 3),
    maxMs: round(sorted.length ? sorted[sorted.length - 1] : null, 3),
  };
}

// ── metric: reconnect timing ───────────────────────────────────────────
async function measureReconnect(sandbox, mode, opts) {
  const errorSurfaces = [];
  const respawns = [];
  let handle = await bootManager(sandbox, mode);

  const teardown = async () => {
    try { await handle.pm.stopAll(); } catch {}
  };

  try {
    for (let roundIndex = 0; roundIndex < opts.reconnectRounds; roundIndex++) {
      const brokenSession = handle.session;
      const started = now();

      if (mode === 'subprocess') {
        const runtime = handle.runtime;
        if (!runtime) throw new Error('reconnect: no plugin runtime');
        runtime.transport.kill('SIGKILL');
        const plugin = handle.pm.plugins.get(PLUGIN_ID);
        await waitFor(() => plugin && plugin.loaded === false, 5000, 'child exit detection');
      } else {
        brokenSession.emit('disconnect', {});
        await waitFor(
          () => handle.registry.get(SESSION_ID) === undefined,
          5000,
          'in-process disconnect detection',
        );
      }
      errorSurfaces.push(now() - started);

      await teardown();
      const respawnStarted = now();
      handle = await bootManager(sandbox, mode);
      await waitFor(
        () => handle.session && handle.session.isAlive && handle.session.isAlive(),
        15000,
        'session alive after respawn',
      );
      respawns.push(now() - respawnStarted);
    }
  } finally {
    await teardown();
  }

  const sortedSurface = [...errorSurfaces].sort((a, b) => a - b);
  const sortedRespawn = [...respawns].sort((a, b) => a - b);
  return {
    rounds: errorSurfaces.length,
    errorSurfaceP50Ms: round(percentile(sortedSurface, 50)),
    errorSurfaceP95Ms: round(percentile(sortedSurface, 95)),
    respawnP50Ms: round(percentile(sortedRespawn, 50)),
    respawnP95Ms: round(percentile(sortedRespawn, 95)),
  };
}

// ── one mode ───────────────────────────────────────────────────────────
async function runMode(mode, opts) {
  const sandbox = makeSandbox();
  const previousHome = process.env.YAET_HOME;
  process.env.YAET_HOME = sandbox.home;

  let handle = null;
  try {
    // Fresh connector registry per mode: both modes register BENCH_RUNTIME.
    connectors.resetConnectors();
    resetConnectorOwners();
    handle = await bootManager(sandbox, mode);
    const terminal = await measureTerminal(handle, opts);
    const frame = await measureVncFrames(handle, opts);
    await handle.pm.stopAll();
    handle = null;

    const reconnect = await measureReconnect(sandbox, mode, opts);
    return { mode, terminal, frame, reconnect };
  } finally {
    if (handle) {
      try { await handle.pm.stopAll(); } catch {}
    }
    if (previousHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = previousHome;
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  }
}

// ── report + gate ──────────────────────────────────────────────────────
function buildReport(result) {
  const sub = result.subprocess;
  const inproc = result.inproc;
  return {
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0] ? os.cpus()[0].model : 'unknown',
      totalMemMb: round(os.totalmem() / (1024 * 1024), 0),
    },
    subprocess: sub,
    inproc,
    derived: {
      terminalSubprocessToInprocRatio: round(
        (sub.terminal.p50Mbps && inproc.terminal.p50Mbps)
          ? sub.terminal.p50Mbps / inproc.terminal.p50Mbps
          : null,
        3,
      ),
      frameP95OverheadMs: round(
        (sub.frame.p95Ms !== null && inproc.frame.p95Ms !== null)
          ? sub.frame.p95Ms - inproc.frame.p95Ms
          : null,
        3,
      ),
    },
  };
}

function defaultThresholds() {
  return {
    // The in-process path hands a Buffer to a listener in the same tick, so its
    // throughput is a lower bound on what the workload can do without IPC and
    // swings by orders of magnitude with GC/scheduler noise. The ratio is only a
    // sanity check (does the process path still move bytes at all); the absolute
    // floor below is the real gate.
    terminal_min_ratio_subprocess_to_inproc: 0.0005,
    terminal_min_mbps: 20,
    terminal_p50_max_ms: 1500,
    frame_p50_max_ms: 20,
    frame_p95_max_ms: 60,
    frame_p99_max_ms: 100,
    reconnect_error_surface_max_ms: 1500,
    reconnect_respawn_max_ms: 5000,
    baseline_throughput_min_fraction: 0.5,
    baseline_latency_max_factor: 3,
  };
}

function evaluateGate(report, baseline) {
  const t = { ...defaultThresholds(), ...((baseline && baseline.thresholds) || {}) };
  const sub = report.subprocess;
  const derived = report.derived;
  const checks = [];

  const add = (name, actual, threshold, pass, direction) => {
    checks.push({ name, actual, threshold, direction, pass });
  };

  add(
    'terminal throughput vs in-process (ratio)',
    derived.terminalSubprocessToInprocRatio,
    t.terminal_min_ratio_subprocess_to_inproc,
    derived.terminalSubprocessToInprocRatio !== null
      && derived.terminalSubprocessToInprocRatio >= t.terminal_min_ratio_subprocess_to_inproc,
    'min',
  );
  add(
    'terminal p50 throughput (MB/s)',
    sub.terminal.p50Mbps,
    t.terminal_min_mbps,
    sub.terminal.p50Mbps !== null && sub.terminal.p50Mbps >= t.terminal_min_mbps,
    'min',
  );
  add(
    'terminal p50 delivery (ms)',
    sub.terminal.p50Ms,
    t.terminal_p50_max_ms,
    sub.terminal.p50Ms !== null && sub.terminal.p50Ms <= t.terminal_p50_max_ms,
    'max',
  );
  add(
    'frame p50 latency (ms)',
    sub.frame.p50Ms,
    t.frame_p50_max_ms,
    sub.frame.p50Ms !== null && sub.frame.p50Ms <= t.frame_p50_max_ms,
    'max',
  );
  add(
    'frame p95 latency (ms)',
    sub.frame.p95Ms,
    t.frame_p95_max_ms,
    sub.frame.p95Ms !== null && sub.frame.p95Ms <= t.frame_p95_max_ms,
    'max',
  );
  add(
    'frame p99 latency (ms)',
    sub.frame.p99Ms,
    t.frame_p99_max_ms,
    sub.frame.p99Ms !== null && sub.frame.p99Ms <= t.frame_p99_max_ms,
    'max',
  );
  add(
    'reconnect error surface p95 (ms)',
    sub.reconnect.errorSurfaceP95Ms,
    t.reconnect_error_surface_max_ms,
    sub.reconnect.errorSurfaceP95Ms !== null
      && sub.reconnect.errorSurfaceP95Ms <= t.reconnect_error_surface_max_ms,
    'max',
  );
  add(
    'reconnect respawn p95 (ms)',
    sub.reconnect.respawnP95Ms,
    t.reconnect_respawn_max_ms,
    sub.reconnect.respawnP95Ms !== null
      && sub.reconnect.respawnP95Ms <= t.reconnect_respawn_max_ms,
    'max',
  );

  if (baseline && baseline.subprocess) {
    const b = baseline.subprocess;
    const bt = b.terminal && b.terminal.p50Mbps;
    if (bt) {
      const floor = bt * t.baseline_throughput_min_fraction;
      add('terminal p50 vs committed baseline (Mbps)', sub.terminal.p50Mbps, round(floor), sub.terminal.p50Mbps >= floor, 'min');
    }
    const latencyBaseline = [
      ['frame p95 vs baseline (ms)', sub.frame.p95Ms, b.frame && b.frame.p95Ms],
      ['reconnect respawn p95 vs baseline (ms)', sub.reconnect.respawnP95Ms, b.reconnect && b.reconnect.respawnP95Ms],
    ];
    for (const [name, actual, base] of latencyBaseline) {
      if (!base) continue;
      const ceiling = base * t.baseline_latency_max_factor;
      add(name, actual, round(ceiling), actual !== null && actual <= ceiling, 'max');
    }
  }

  return { thresholds: t, checks, ok: checks.every((c) => c.pass) };
}

function printReport(report, gate) {
  const yes = (v) => (v === null || v === undefined ? 'n/a' : v);
  const pad = (v, n) => String(v).padEnd(n);
  const lines = [];
  lines.push('');
  lines.push('Plugin runtime benchmark (issue #312)');
  lines.push(`  node ${report.environment.node} / ${report.environment.platform}-${report.environment.arch}`);
  lines.push(`  ${report.environment.cpus}x ${report.environment.cpuModel}`);
  lines.push('');
  lines.push('Terminal throughput (10 MB session output unless --bytes)');
  lines.push('  mode        p50 ms   p95 ms   p50 MB/s  p95 MB/s  main RSSΔ MB  child peak MB');
  for (const mode of ['subprocess', 'inproc']) {
    const m = report[mode].terminal;
    lines.push(`  ${pad(mode, 10)}  ${pad(yes(m.p50Ms), 7)} ${pad(yes(m.p95Ms), 8)} ${pad(yes(m.p50Mbps), 9)} ${pad(yes(m.p95Mbps), 9)} ${pad(yes(m.mainRssDeltaMb), 12)} ${pad(yes(m.childPeakRssMb), 13)}`);
  }
  lines.push(`  subprocess / in-process throughput ratio: ${yes(report.derived.terminalSubprocessToInprocRatio)}`);
  lines.push('');
  lines.push('VNC frame relay (source frame -> shipped VncDesktop relay -> WebSocket client)');
  lines.push('  mode        p50 ms   p95 ms   p99 ms   max ms   frames');
  for (const mode of ['subprocess', 'inproc']) {
    const m = report[mode].frame;
    lines.push(`  ${pad(mode, 10)}  ${pad(yes(m.p50Ms), 7)} ${pad(yes(m.p95Ms), 8)} ${pad(yes(m.p99Ms), 8)} ${pad(yes(m.maxMs), 8)} ${yes(m.frames)}`);
  }
  lines.push(`  p95 overhead vs in-process: ${yes(report.derived.frameP95OverheadMs)} ms`);
  lines.push('');
  lines.push('Reconnect (kill child / disconnect -> error surfaced -> fresh runtime ready)');
  lines.push('  mode        error p50   error p95   respawn p50   respawn p95   rounds');
  for (const mode of ['subprocess', 'inproc']) {
    const m = report[mode].reconnect;
    lines.push(`  ${pad(mode, 10)}  ${pad(yes(m.errorSurfaceP50Ms), 9)} ${pad(yes(m.errorSurfaceP95Ms), 10)} ${pad(yes(m.respawnP50Ms), 12)} ${pad(yes(m.respawnP95Ms), 12)} ${yes(m.rounds)}`);
  }
  lines.push('');
  lines.push('Gate');
  for (const check of gate.checks) {
    lines.push(`  ${check.pass ? 'PASS' : 'FAIL'}  ${check.name}: ${yes(check.actual)} (${check.direction} ${check.threshold})`);
  }
  lines.push('');
  lines.push(gate.ok ? 'gate: PASS' : 'gate: FAIL');
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ── gate self-test ─────────────────────────────────────────────────────
function selfTestGate() {
  const baseline = null;
  const healthy = {
    subprocess: {
      terminal: { p50Ms: 100, p50Mbps: 100 },
      frame: { p50Ms: 1, p95Ms: 2, p99Ms: 3 },
      reconnect: { errorSurfaceP95Ms: 10, respawnP95Ms: 100 },
    },
    inproc: { terminal: { p50Mbps: 1000 } },
    derived: { terminalSubprocessToInprocRatio: 0.1 },
  };
  const regressed = {
    subprocess: {
      terminal: { p50Ms: 9000, p50Mbps: 1 },
      frame: { p50Ms: 500, p95Ms: 900, p99Ms: 1200 },
      reconnect: { errorSurfaceP95Ms: 9000, respawnP95Ms: 9000 },
    },
    inproc: { terminal: { p50Mbps: 1000 } },
    derived: { terminalSubprocessToInprocRatio: 0.001 },
  };
  const healthyGate = evaluateGate(healthy, baseline);
  const regressedGate = evaluateGate(regressed, baseline);
  const ok = healthyGate.ok && !regressedGate.ok;
  process.stdout.write(`gate self-test: ${ok ? 'OK' : 'BROKEN'} `
    + `(healthy=${healthyGate.ok ? 'pass' : 'fail'}, regressed=${regressedGate.ok ? 'pass' : 'fail'})\n`);
  if (!ok) {
    process.stdout.write('The gate did not distinguish a healthy run from a regression.\n');
    process.exit(1);
  }
}

// ── main ───────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTestGate) {
    selfTestGate();
    return;
  }

  process.stdout.write('measuring plugin runtime (subprocess then in-process)...\n');
  const subprocess = await runMode('subprocess', opts);
  const inproc = await runMode('inproc', opts);
  const report = buildReport({ subprocess, inproc });

  const baseline = fs.existsSync(BASELINE_PATH)
    ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
    : null;

  if (opts.updateBaseline) {
    const next = { ...report, thresholds: defaultThresholds() };
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
    const gate = evaluateGate(report, next);
    printReport(report, gate);
    process.stdout.write(`\nbaseline written to ${path.relative(REPO, BASELINE_PATH)}\n`);
    return;
  }

  const gate = evaluateGate(report, baseline);
  printReport(report, gate);
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
  if (opts.json) process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`);

  if (!baseline) {
    process.stdout.write('\nno baseline yet; run with --update-baseline to record one\n');
  }
  if (!gate.ok) process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`benchmark failed: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
