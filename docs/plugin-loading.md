# Plugin Loading — Implementation

## Two Loading Paths

YAET has two independent plugin loading mechanisms — one for **bundled** plugins (shipped with the app) and one for **external** plugins (user-installed at `~/.yaet/plugins/`).

### Bundled Plugins (build-time)

Bundled plugins' frontend files are TypeScript (`.plugin.ts`) that import Angular components and services — they must be compiled into the Angular bundle at build time.

#### Frontend loading flow

```
scripts/generate-plugin-barrel.js (build-time)
  │
  ├─ Scan plugins/*/manifest.json
  │   ├─ Extract id, manifest.frontend.plugin/entry → plugin file path
  │   ├─ For each plugin: generate import + registerPluginEntry() call
  │   └─ Output: plugins/generated-plugin-registry.ts
  │
  ├─ Run via: npm run build / npm start / npm test:e2e
  │   (prebuild / preserve hooks in package.json)
  │
  └─ Commit to repo so the file always exists
```

**Generated barrel** (`plugins/generated-plugin-registry.ts`):

```typescript
// Auto-generated. Reads manifest.json from each plugin directory.
import { registerPluginEntry } from '../front/src/app/plugin/services/plugin-import-registry';
import { register as __ssh_terminalRegister } from './ssh-terminal/frontend/ssh.plugin';
// ... one import per plugin ...

registerPluginEntry('ssh-terminal', __ssh_terminalRegister);
// ... one call per plugin ...
```

**Runtime flow** (Angular startup):

```
app.component.ts → ngOnInit()
  │
  ├─ PluginLoaderService.loadExternalPlugins()
  │   (handles external plugins only, see below)
  │
  └─ sessionService.initSessionFactories()
      │
      ├─ session.service.ts imports '../../../plugins/generated-plugin-registry'
      │   (side-effect import triggers all plugin module evaluation)
      │
      ├─ Each plugin's self-registration:
      │   registerPluginEntry('ssh-terminal', __ssh_terminalRegister)
      │   → stored in PLUGIN_ENTRIES map
      │
      ├─ getRegisteredPluginIds() → ['ssh-terminal', 'telnet-terminal', ...]
      │
      └─ For each pluginId:
          loadBundledPluginModule(id) → { register }
          module.register(registry, injector)
          → PluginRegistryService stores: category type, form metadata, manifest
```

**Key files for bundled loading:**

| File | Role |
|------|------|
| `scripts/generate-plugin-barrel.js` | Build-time script: scans manifest.json, generates barrel |
| `plugins/generated-plugin-registry.ts` | Auto-generated: statically imports all plugin modules, registers entries |
| `front/src/app/plugin/services/plugin-import-registry.ts` | Runtime registry: stores `register()` functions, provides lookup |
| `front/src/app/services/session.service.ts` | Init trigger: imports barrel, calls each plugin's `register()` |

**Adding a new bundled plugin:** drop its directory in `plugins/` with a `manifest.json` → the generation script detects it automatically on next build. No manual barrel editing needed.

---

### External Plugins (runtime)

External plugins live at `~/.yaet/plugins/<id>/` and are loaded entirely at runtime — no rebuild required. Their frontend code is pre-compiled JavaScript, not TypeScript.

**Security**: External plugins are disabled by default and must be explicitly enabled. IPC channels are restricted to manifest declarations. `secretService`, `projectRequire`, and `runtimeAPI` are all sandboxed.

#### Backend loading flow (app process → child process)

```
electronMain.js → app.on('ready')
  │
  ├─ initPluginHandler(log, platform)   ← back/src/adapter/ipc/pluginHandler.js
  │   └─ constructs the manager: new PluginManager(<repo>/back, log, { ipc: ipcMain })
  ├─ pluginManager.discover()
  │   └─ Scan plugins/ AND ~/.yaet/plugins/ for manifest.json
  │       └─ External plugins that conflict with bundled ids are SKIPPED (security)
  │
  ├─ pluginManager.writeMergedManifest()
  │   └─ combined ipc channels → plugins/generated-plugin-manifest.json
  │       (sandboxed preload has no fs: the main process serves it
  │        via sync IPC `plugins.getMergedManifestSync` at window load)
  │
  └─ pluginManager.loadAll(context)          ← prepares, forks nothing (#317)
      └─ For each enabled plugin:
          register lazy connector proxy for manifest.profileType
          install forwarding IPC placeholders for declared channels
          └─ first real need (IPC message / createConnector() method call / first HTTP request under the plugin's `expressPrefix`, #320):
              PluginRuntimeHost.start() → child_process.fork(... --permission ...)
              └─ in the child:
                  require(backend/index.js) → createRoutes(context)   (`register` is the legacy alias)
                  → IPC handlers are reached through the capability RPC
                    (undeclared channels are refused in the app process)
              (concurrent first needs share one start promise — single-flight)
```

#### Idle reaping (#319)

A started backend that has been completely idle for `general.pluginIdleReapSeconds`
(default **300 s**; `0` or a negative value disables) is stopped through the ordinary
`stop()` path — shutdown → 2 s grace → `SIGKILL` — and forked again on the next need.
"Completely idle" is judged at the moment the timer fires: no session registered for
the plugin, no in-flight IPC/session/terminal/express/connector request, and no
renderer listener beyond the lazy placeholder. A request that arrives while the reap
is running waits for it and then starts a fresh child (single-flight, as above) instead
of hanging on the dying one. The forwarding placeholders remain installed during a
reap (removing them would make the plugin unreachable), the connector type is re-armed
behind a lazy proxy (`rearmLazyConnector`), and the old child's sessions are
unregistered first — a restarted backend starts clean, with **no replay** of old
session state. There is no in-process fallback after a reap. Before/after RSS/PSS
numbers: [`plugin-startup-baseline.md`](plugin-startup-baseline.md).

#### Frontend loading flow (Angular renderer)

```
App starts → app.component.ts → ngOnInit()
  │
  ├─ PluginLoaderService.loadExternalPlugins()
  │   ├─ IPC invoke: plugins.getMergedManifest
  │   │   → pluginHandler reads generated-plugin-manifest.json
  │   │   → returns merged plugin metadata
  │   │
  │   ├─ For each plugin where source === 'external':
  │   │   ├─ IPC invoke: plugins.readFrontend(id)
  │   │   │   (main process reads frontend/index.js, returns as string)
  │   │   ├─ Execute via blob-URL <script> (CSP-safe, no unsafe-inline needed;
  │   │   │   URLs revoked on reload)
  │   │   ├─ Plugin registers: window.__<ID>_PLUGIN__ = { manifest, profileFormElement }
  │   │   └─ PluginLoaderService calls registry.registerExternalPlugin()
  │   │
  │   └─ External plugins reuse RemoteTerminalProfileFormComponent for profile forms
  │
  ├─ sessionService.initSessionFactories()
  │   └─ (handles bundled plugins only, see above)
  │
  └─ When user opens a connection:
      create(profile, profileType)
        ├─ registry.getBundledPlugin(profileType) ? → BundledPlugin
        ├─ registry.getExternalPlugin(profileType) ? → PluginSession (IPC-based)
        └─ fallback → generic Session
```

#### External plugin frontend: window.__<ID>_PLUGIN__

The frontend bundle must expose a global variable for the host app to read metadata:

```javascript
// Key MUST be __<ID>_PLUGIN__ where ID = manifest.id with hyphens → underscores, uppercased
// For manifest id "ssh-terminal": key = __SSH_TERMINAL_PLUGIN__
window.__SSH_TERMINAL_PLUGIN__ = {
  manifest: {
    id: 'ssh-terminal',
    name: 'SSH Terminal (External)',
    category: 'TERMINAL',
    profileType: 'SSH_TERMINAL',
  },
  profileFormElement: 'ssh-terminal-profile-form',
};
```

---

See [`ext-plugins-example/webdav-file-explorer/`](../ext-plugins-example/webdav-file-explorer/) for a working external WebDAV FILE_EXPLORER plugin — a complete example with backend REST API, Web Component profile form, and core auth integration.

## Plugin Structure

### Bundled (shipped with app)

```
plugins/
└── my-connection-type/
    ├── manifest.json              # Metadata (id, category, profileType, ipc channels)
    ├── backend/
    │   ├── index.js               # createRoutes(ctx) (+ module-level createConnector) — IPC handlers
    │   └── my.connector.js        # Runtime connector
    └── frontend/
        ├── my.plugin.ts           # Angular plugin registration (compiled into bundle)
        └── ...                    # Angular components, services (compiled into bundle)
```

### External (user-installed at ~/.yaet/plugins/)

```
~/.yaet/plugins/ssh-terminal/
├── manifest.json              # Metadata (id, category, profileType, ipc channels)
├── backend/
│   ├── index.js               # createRoutes(ctx) (+ module-level createConnector) — IPC handlers
│   └── ssh.connector.js       # Runtime connector (self-contained)
└── frontend/
    └── index.js               # Pre-built JS bundle (Web Component or metadata only)
```

**Important**: The directory name MUST match `manifest.json → id`. PluginManager constructs backend path as `path.join(baseDir, id, backend)`. External plugins are disabled by default — they must be explicitly enabled via `~/.yaet/plugins/enabled.json`.

---

## manifest.json

```json
{
  "id": "ssh-terminal",
  "name": "SSH Terminal (External)",
  "version": "1.0.0",
  "description": "External SSH terminal plugin",
  "category": "TERMINAL",
  "profileType": "SSH_TERMINAL",
  "defaultPort": 22,
  "icon": "terminal",
  "enabled": true,
  "secretTypes": ["LOGIN_PASSWORD", "SSH_KEY"],
  "supportedAuthTypes": ["N/A", "login", "secret"],
  "backend": "./backend/index.js",
  "frontend": {
    "entry": "./frontend/index.js",
    "profileFormElement": "ssh-terminal-profile-form"
  },
  "ipc": {
    "send": ["session.open.terminal.ssh", "session.close.terminal.ssh"],
    "invoke": [],
    "on": ["session.disconnect.terminal.ssh"]
  }
}
```

Manifest fields shared by both loading paths:

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique identifier (kebab-case), must match directory name |
| `category` | Yes | `TERMINAL`, `FILE_EXPLORER`, `REMOTE_DESKTOP`, or `CUSTOM` |
| `profileType` | Yes | Unique type string (e.g. `SSH_TERMINAL`, `VNC_REMOTE_DESKTOP`) |
| `backend` | Yes | Path to backend entry (relative to plugin dir) |
| `ipc.send` | No | IPC channels the plugin listens on (renderer → main, fire-and-forget) |
| `ipc.invoke` | No | IPC channels the plugin handles (renderer → main, request/response) |
| `ipc.on` | No | IPC channels the plugin sends (main → renderer) |

For bundled plugins:
- `frontend.plugin` — path to the `.plugin.ts` file (e.g. `./frontend/ssh.plugin`)
- `frontend.entry` — alternative path used by some plugins

For external plugins:
- `frontend.entry` — path to pre-built JS bundle (e.g. `./frontend/index.js`)
- `frontend.profileFormElement` — Web Component tag name for the profile form
- `supportedAuthTypes` — optional; `["N/A", "login", "secret"]` — declares which auth modes the plugin supports. When set, the core renders `<app-auth-form>` for auth type selection
- `secretTypes` — optional; `["LOGIN_PASSWORD", "PASSWORD_ONLY"]` — filters the secret dropdown in the auth form

---

## Backend: Resolving npm Dependencies

An external plugin that ships only its sources has no `node_modules` of its own. To use npm packages like `ssh2` without bundling them, list them in the manifest's `dependencies` and use `context.projectRequire()` (which permits Node builtins + those declared modules and throws for anything else):

```javascript
// backend/index.js
const { SshTerminalSession } = require('./ssh.connector');

const ID = 'ssh-terminal';
const PROFILE_TYPES = ['SSH_TERMINAL'];

function sessionOpts(ctx) {
  return {
    proxyTunnel: ctx.proxyTunnel || null,           // (log) => ProxyService
    knownHostsService: ctx.knownHostsService || null, // (log) => KnownHostsService
  };
}

/** Capability — registered by the headless bootstrap (back/src/host/plugins/loader.js). */
function createConnector(ctx) {
  const opts = sessionOpts(ctx);
  return (log, config) => new SshTerminalSession(log, config, opts);
}

function resolveMaybe(value) {
  return typeof value === 'function' ? value() : value;
}

/** Transport — invoked by the Electron host (runtime/core/pluginHost.js). */
function createRoutes(context) {
  const { ipcMain, logger } = context;
  const api = resolveMaybe(context.runtimeAPI);
  const terminalMap = context.terminalMap;
  const opts = sessionOpts(context);

  // runtime.getConnector(profileId) needs the same factory the headless
  // bootstrap registers in runtime/connectors/registry.
  if (api && typeof api.registerConnector === 'function') {
    api.registerConnector('SSH_TERMINAL', (log, config) => new SshTerminalSession(log, config, opts));
  }

  const newSession = () => {
    if (api && typeof api.createConnector === 'function') return api.createConnector('SSH_TERMINAL', logger);
    return new SshTerminalSession(logger, null, opts);
  };

  ipcMain.on('session.open.terminal.ssh', async (event, data) => {
    const session = newSession();

    session.on('output', ({ data: output }) => {
      event.sender.send('terminal.output', { id: data.id, data: output });
    });

    session.on('error', ({ error }) => {
      event.sender.send('error', { category: 'ssh', id: data.id, error });
    });

    session.on('disconnect', ({ error }) => {
      event.sender.send('session.disconnect.terminal.ssh', { id: data.id, error: !!error });
    });

    try {
      let proxy = null;
      if (data.proxyId && context.proxyService) {
        const proxies = resolveMaybe(context.proxyService);
        if (proxies?.proxies) proxy = proxies.proxies.find(p => p.id === data.proxyId);
      }

      const secretRepo = resolveMaybe(context.secretService);

      await session.connect({
        ...data.config, proxy, secretRepo, id: data.id,
        initPath: data.initPath, initCmd: data.initCmd,
        rows: data.rows, cols: data.cols,
      });

      const registry = resolveMaybe(context.sessionRegistry);
      if (registry) registry.register(data.id, 'ssh', 'user', session);

      if (terminalMap) {
        terminalMap.set(data.id, {
          type: 'ssh', process: session.conn, stream: session.stream,
          callback: (input) => session.write(input),
        });
      }
    } catch (error) {
      event.sender.send('error', { category: 'ssh', id: data.id, error: error.message });
    }
  });

  ipcMain.on('session.close.terminal.ssh', (event, data) => {
    const registry = resolveMaybe(context.sessionRegistry);
    const entry = registry ? registry.get(data.id) : null;
    if (entry?.session) entry.session.close();
    if (registry) registry.unregister(data.id);
  });

  logger.info('[ssh-terminal] routes registered');
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes };
```

## Backend: Self-Contained Connector

The connector must be self-contained — it cannot `require()` runtime internals (`back/src/**`) via relative paths. Bundled plugins may `require('ssh2')` directly; external plugins either declare it in their own `package.json` or go through the manifest-restricted `context.projectRequire()`:

```javascript
// backend/ssh.connector.js
const EventEmitter = require('events');
const { Client } = require('ssh2');

class SshTerminalSession extends EventEmitter {
  constructor(log, config = {}, opts = {}) {
    super();
    this.log = log;
    this._config = config;              // resolved profile config (host/port/credentials)
    this._opts = opts;                  // { proxyTunnel, knownHostsService }
    this.conn = null;
    this.stream = null;
    this._connected = false;
  }

  async connect(options = {}) {
    const { proxy, proxyService, secretRepo, initPath, initCmd, rows, cols, id, ...sshConfig } = options;
    // ... connection logic ...
  }

  async write(data) {
    if (this.stream) { this.stream.write(data); return true; }
    return false;
  }

  async resize(cols, rows) {
    if (this.stream) this.stream.setWindow(rows, cols, null, null);
  }

  async close() {
    if (this.conn) { this.conn.end(); this.conn = null; this.stream = null; this._connected = false; }
  }
}

module.exports = { SshTerminalSession };
```

## Plugin Self-Managed Dependencies

External plugins can declare their own npm dependencies via a `package.json` in the plugin directory. When `PluginManager.discover()` scans a plugin directory, it checks for `package.json`. If found, and `node_modules` is missing or out of date, it automatically runs `npm install --ignore-scripts` in that directory.

**Where this happens:** `PluginManager._installPluginDeps()` in `back/src/runtime/core/pluginHost.js` (called from `_scanDirectory()`):

```javascript
_installPluginDeps(pluginDir) {
    const pkgPath = path.join(pluginDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return;

    const nmPath = path.join(pluginDir, 'node_modules');
    if (fs.existsSync(nmPath)) {
        // Skip if node_modules already exists and is newer than package.json
        try {
            const pkgMtime = fs.statSync(pkgPath).mtimeMs;
            const nmMtime = fs.statSync(nmPath).mtimeMs;
            if (nmMtime >= pkgMtime) return;
        } catch {}
    }

    try {
        execSync('npm install --ignore-scripts', { cwd: pluginDir, stdio: 'pipe', timeout: 60000 });
    } catch (err) {
        // Non-fatal — plugin can still use context.projectRequire() as fallback
    }
}
```

**When it runs:**
- On every `discover()` call (app startup, external reload)
- For both bundled and external plugins that have `package.json`
- Installs all dependencies (`npm install --ignore-scripts`, not `--production`) so both runtime and build deps are available without executing install scripts

**Use cases:**
- A plugin that ships a pre-built frontend bundle but needs a build dependency like `spice-client` at build time
- A plugin backend that needs its own npm packages instead of using `context.projectRequire()`
- Any plugin that wants to manage its dependencies independently of the core application

**Example** (`~/.yaet/plugins/spice-remote-desktop/package.json`):
```json
{
  "name": "spice-remote-desktop",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "build": "node build.js"
  },
  "devDependencies": {
    "spice-client": "^1.2.0"
  }
}
```

Note that `context.projectRequire()` remains available for backward compatibility — plugins can use either approach or mix both.

## Merged Manifest

PluginManager writes a merged manifest (`generated-plugin-manifest.json`) to both locations:
- `plugins/generated-plugin-manifest.json` (for dev mode)
- `~/.yaet/plugins/generated-plugin-manifest.json` (for production)

The merged manifest includes per-plugin `ipcChannels`:

```json
{
  "version": 1,
  "plugins": {
    "ssh-terminal": {
      "name": "SSH Terminal (External)",
      "version": "1.0.0",
      "category": "TERMINAL",
      "profileType": "SSH_TERMINAL",
      "source": "external",
      "openNewTab": true,
      "frontendEntry": "plugins/ssh-terminal/frontend/index.js",
      "ipcChannels": {
        "send": ["session.open.terminal.ssh", "session.close.terminal.ssh"],
        "invoke": [],
        "on": ["session.disconnect.terminal.ssh"]
      }
    }
  },
  "ipc": {
    "send": ["session.open.terminal.ssh", "session.close.terminal.ssh"],
    "invoke": [],
    "on": ["session.disconnect.terminal.ssh"]
  }
}
```

## Key Files

| File | Role |
|------|------|
| `scripts/generate-plugin-barrel.js` | Build-time: scans `manifest.json`, generates bundled plugin barrel |
| `plugins/generated-plugin-registry.ts` | Auto-generated: statically imports all bundled plugin modules |
| `plugins/generated-plugin-manifest.json` | Auto-generated: merged IPC channels for preload whitelist |
| `back/src/runtime/core/pluginHost.js` | Main process: discovers plugins, writes merged manifest, loads backends |
| `back/src/host/electron/preload.js` | Sandboxed IPC whitelist (core list + plugin channels fetched from main via sync IPC; no Node builtins, fail-closed) |
| `back/src/adapter/ipc/pluginHandler.js` | IPC handlers: frontend reading, manifest serving |
| `front/src/app/plugin/services/plugin-import-registry.ts` | Renderer: registry for bundled plugin `register()` functions |
| `front/src/app/plugin/services/plugin-loader.service.ts` | Renderer: loads external plugin frontend bundles via IPC |
| `front/src/app/plugin/services/plugin-registry.service.ts` | Renderer: stores plugin metadata + ipcChannels |
| `front/src/app/services/session.service.ts` | Creates sessions for both bundled and external plugins |
| `front/src/app/domain/session/PluginSession.ts` | Generic session using manifest IPC channels |

## Context Object

The `context` passed to `createRoutes()` (and to `createConnector(ctx)` / `createDesktop(ctx)`) in backend code includes:

| Property | Type | Description |
|---|---|---|
| `ipcMain` | Restricted wrapper (`handle`/`on`/`removeHandler`/`removeAllListeners`) | Register IPC handlers — **only for channels declared in the manifest's `ipc` section** |
| `logger` | `electron-log` | Logging |
| `platform` | object | Platform services (`keyring`, …) |
| `terminalMap` | `Map` | Shared terminal session map |
| `sessionRegistry` | `SessionRegistry` or `() => SessionRegistry` | Session tracking |
| `runtimeAPI` | Restricted wrapper object (not a getter) | `registerConnector(type, factory)` / `registerConfigResolver(type, resolver)` — only for the manifest's declared `profileType` |
| `proxyService` | `() => {proxies: [...]}` | Proxy **repository** getter (config entries) |
| `proxyTunnel` | `(log) => ProxyService` | Tunnelling service (SOCKS/HTTP CONNECT) |
| `knownHostsService` | `(log) => KnownHostsService` | Pinned host-key store |
| `secretService` | `() => {secrets, findSecretById, findSecretByName}` | Decrypted secrets — restricted object getter, filtered to the manifest's declared `secretTypes` |
| `expressApp` | `() => Express` | Shared REST app (file explorers) |
| `settings` | `() => Settings` | App settings (lazy-loaded) |
| `projectRequire` | Function | `require()` restricted to Node builtins + modules listed in the manifest's `dependencies` |
| `appRoot` | string | Absolute path to the project root |
