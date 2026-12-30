/**
 * Node permission model for plugin child processes (#306 D2).
 *
 * The child is started with `--permission` and a small allowlist: it may read
 * its own plugin directory, the project's `node_modules`, the plugin runtime
 * itself and its own temp directory; it may write only that temp directory.
 * `child_process` is denied by the permission model, except for bundled
 * plugins that declare it in manifest dependencies (`allowChildProcess`, e.g.
 * RDP's mstsc launcher and WinRM's exec).
 *
 * This narrows the file and process-creation surface. It is **not** a sandbox:
 * network access is opened explicitly (`--allow-net`) because plugins are
 * network clients by nature (ssh, telnet, docker, remote desktop).
 *
 * `--allow-net` is required from Node 26 on: the permission model there gates
 * `net.connect`/`server.listen` behind it, so a child started with only the fs
 * flags fails every connection with `ERR_ACCESS_DENIED … Use --allow-net`
 * (measured: 22.23.1 still allows net and *rejects* the flag as a bad option,
 * 26.12.1 denies net without it). So the flag is planned only when the runtime
 * accepts it - see `supportsAllowNet()`.
 *
 * The child performs its own check at bootstrap and reports the result; when
 * the flags are missing or ignored it reports `sandboxed: false` and the host
 * logs an error instead of pretending the plugin is isolated.
 */

const fs = require('fs');
const { spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

/**
 * The node_modules directory the plugin runtime itself resolves from.
 *
 * `expressShim` requires `express` from the runtime's own location, and the
 * module loader checks the *real* path of every resolved file. In a normal
 * install this is the same directory as `<projectRoot>/node_modules`; when a
 * host points projectRoot somewhere else (tests use a temp dir) it is not,
 * and the child would fail to boot with ERR_ACCESS_DENIED before any plugin
 * code runs. Walk up from this file instead of guessing an offset.
 */
function runtimeModulesRoot() {
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(dir, 'node_modules');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Real-filesystem directories that contain an asar archive among `paths`.
 *
 * Node's CommonJS package-type lookup (`internalModuleReadJSON`) is not
 * asar-aware, so for a module loaded from `app.asar` it walks the *real*
 * filesystem above the archive looking for a `package.json`. With the
 * permission model on, reading those candidates raises ERR_ACCESS_DENIED
 * before they can ENOENT (a denied syscall never reports "not found"), so the
 * child died at bootstrap with "Access to this API has been restricted" — the
 * packaged-build SSH black screen. The archive's parent directory must stay
 * readable so that lookup terminates.
 */
function asarParentDirs(paths) {
  const out = new Set();
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    const match = resolved.match(/^(.*?\.asar)(?:[\\/]|$)/i);
    if (match) out.add(path.dirname(match[1]));
  }
  return out;
}

let allowNetCache = null;

/**
 * Environment for a probe that runs `process.execPath` as Node.
 *
 * Under Electron `process.execPath` is the Electron binary, so a spawn without
 * `ELECTRON_RUN_AS_NODE=1` starts another copy of the app instead of a Node
 * process. With a live instance holding the single-instance lock that copy
 * exits 0, making `supportsAllowNet()` report true for a Node runtime that
 * actually rejects `--allow-net`; every plugin child then dies with
 * `bad option: --allow-net` (packaged SSH black screen). With no instance
 * running the probe pops up an extra GUI window. `child_process.fork()` sets
 * this variable itself, so the probe must match the fork transport.
 */
function nodeProbeEnv() {
  const env = { ...process.env };
  if (process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/**
 * Whether `process.execPath` accepts `--allow-net` (Node >= 26; 22.x answers
 * `bad option` and exits 9, and does not gate the network at all). Cached: the
 * answer depends on the interpreter, not on the plugin.
 */
function supportsAllowNet() {
  if (allowNetCache !== null) return allowNetCache;
  try {
    const r = spawnSync(
      process.execPath,
      ['--permission', '--allow-net', '-e', ''],
      { timeout: 10000, env: nodeProbeEnv() },
    );
    allowNetCache = r.status === 0;
  } catch {
    allowNetCache = false;
  }
  return allowNetCache;
}

/**
 * Compute the execArgv for a plugin child process and prepare its temp dir.
 *
 * The temp dir is created here, in the main process, because the child cannot
 * create directories once the permission model is active.
 *
 * @param {object} opts
 * @param {string} opts.pluginId
 * @param {string} opts.pluginDir - the plugin's own directory (code + its deps)
 * @param {string} opts.projectRoot - the project root (its node_modules)
 * @param {string} [opts.tmpRoot] - base for the per-plugin temp dir
 * @returns {{execArgv: string[], tmpDir: string, supported: boolean}}
 */
function planSandbox({
  pluginId, pluginDir, projectRoot, tmpRoot = os.tmpdir(), extraRead = [], allowAddons = false, allowChildProcess = false,
}) {
  const tmpDir = path.join(tmpRoot, 'yaet-plugins', pluginId);
  fs.mkdirSync(tmpDir, { recursive: true });

  const projectModules = path.join(path.resolve(projectRoot), 'node_modules');
  const execArgv = [
    '--permission',
    ...(supportsAllowNet() ? ['--allow-net'] : []),
    `--allow-fs-read=${path.resolve(pluginDir)}`,
    `--allow-fs-read=${projectModules}`,
    `--allow-fs-read=${__dirname}`,
    `--allow-fs-read=${tmpDir}`,
    `--allow-fs-write=${tmpDir}`,
  ];

  const runtimeModules = runtimeModulesRoot();
  if (runtimeModules && runtimeModules !== projectModules) {
    execArgv.push(`--allow-fs-read=${runtimeModules}`);
  }

  // Native addons are disabled outright under the permission model
  // (`ERR_DLOPEN_DISABLED`). A plugin that declares a native dependency
  // (`manifest.nativeDependencies`) gets `--allow-addons`; the host decides, the
  // planner only encodes the decision. Node warns that this flag can undercut
  // the model, which is why it is per-plugin and declared, never global.
  if (allowAddons) execArgv.push('--allow-addons');

  // Only bundled plugins whose manifest declares `child_process` get this
  // (RDP spans mstsc on Windows, WinRM runs exec/pty). External plugins never.
  if (allowChildProcess) execArgv.push('--allow-child-process');

  // `node-gyp-build` (used by serialport and every prebuild-based package) calls
  // `fs.existsSync('/etc/alpine-release')` while resolving its binary. The
  // permission model denies the read even when the file does not exist, so a
  // native plugin dies inside its own loader with ERR_ACCESS_DENIED unless the
  // probe path is readable. These two files are read-only distro markers.
  for (const probe of ['/etc/alpine-release', '/etc/os-release']) {
    execArgv.push(`--allow-fs-read=${probe}`);
  }

  // The host-key comparison rules are plain string matching on entries the child
  // fetches over a capability. The child requires this one file (it is runtime
  // code, not plugin code), so it must stay readable for every plugin.
  const knownHostsMatch = path.join(__dirname, '..', '..', 'services', 'knownHostsMatch.js');
  if (fs.existsSync(knownHostsMatch)) execArgv.push(`--allow-fs-read=${knownHostsMatch}`);

  // Bundled plugins are app code and import the app's own modules
  // (`back/src/runtime/interfaces/...`), which live outside both the plugin
  // directory and node_modules. The host passes those roots in explicitly - it is
  // a declared capability, not a blanket "bundled is trusted" branch here.
  for (const extra of extraRead || []) {
    const resolved = path.resolve(extra);
    if (!execArgv.includes(`--allow-fs-read=${resolved}`)) {
      execArgv.push(`--allow-fs-read=${resolved}`);
    }
  }

  // Packaged builds keep the plugin and its deps inside app.asar. Allow the
  // archive's real parent so Node's package-type lookup above it terminates
  // instead of tripping the permission model (see asarParentDirs()).
  for (const dir of asarParentDirs([pluginDir, projectRoot, __dirname, ...(extraRead || [])])) {
    const flag = `--allow-fs-read=${dir}`;
    if (!execArgv.includes(flag)) execArgv.push(flag);
  }

  return { execArgv, tmpDir, supported: true };
}

/**
 * Check that `execArgv` really denies reading outside the allowlist.
 *
 * Starts a minimal `node -e` that reads `/etc/hostname`. Used by the tests and
 * available for a startup check; a failed probe is a warning, never a reason
 * to skip plugin startup (the child's own report is the source of truth).
 *
 * @param {string[]} execArgv
 * @returns {{denied: boolean, status: number|null, stderr: string}}
 */
function probe(execArgv = []) {
  const { spawnSync } = require('child_process');
  const result = spawnSync(
    process.execPath,
    [...execArgv, '-e', "require('fs').readFileSync('/etc/hostname')"],
    { encoding: 'utf8', timeout: 10000, env: nodeProbeEnv() },
  );
  const stderr = result.stderr || '';
  return {
    denied: result.status !== 0 && stderr.includes('ERR_ACCESS_DENIED'),
    status: result.status,
    stderr,
  };
}

module.exports = { planSandbox, probe, supportsAllowNet, nodeProbeEnv };
