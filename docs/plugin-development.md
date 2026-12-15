# YAET Plugin Development Guide

## Overview

YAET uses a plugin system to manage connection types (SSH, Telnet, FTP, etc.). Each plugin provides:
- **Backend**: IPC handler + runtime connector (Node.js process of its own, forked by the app; exports `createConnector` / `createRoutes` and reaches the app only through the capability RPC)
- **Frontend**: profile form component (Web Component or Angular component)
- **Manifest**: Metadata declaration (IPC channels, profile type, category)

Plugins live in two locations:
- **Bundled**: `plugins/<id>/` at the project root (shipped with the app)
- **External**: `~/.yaet/plugins/<id>/` (user-installed)
  - **Security**: external plugins are **disabled by default** and must be explicitly enabled via `pluginManager.enablePlugin(id)` (stored in `~/.yaet/plugins/enabled.json`)
  - **Security**: external plugins that conflict with bundled plugin IDs are **skipped** entirely
  - **Security**: external plugins run with `npm install --ignore-scripts` (blocks postinstall scripts)
  - **Security**: IPC is restricted — plugins can only register channels declared in their manifest
  - **Security**: `secretService` is filtered by `secretTypes` — plugins only access declared secret types
  - **Security**: `projectRequire` is whitelisted — only modules declared in manifest `dependencies` + Node.js builtins
  - **Security**: manifest SHA-256 integrity check; optional HMAC-SHA256 signature
  - **Security**: CSP removes `unsafe-inline`/`unsafe-eval`; frontend loaded via blob URL

See [`ext-plugins-example/webdav-file-explorer/`](../ext-plugins-example/webdav-file-explorer/) for a working external WebDAV FILE_EXPLORER plugin example.

## How It Works

### Startup Flow

```
Electron app starts
  │
  ├─ PluginManager.discover()             ← scans plugins/ AND ~/.yaet/plugins/
  │   ├─ for each plugin dir with package.json:
  │   │   └─ auto-run npm install --ignore-scripts if node_modules missing or outdated
  │   └─ external plugins that conflict with bundled ids are SKIPPED (security)
  ├─ PluginManager.writeMergedManifest()  ← writes generated-plugin-manifest.json to both locations
  │
  ├─ new BrowserWindow(preload.js)
  │   └─ preload.js (sandboxed, no fs) fetches the merged manifest from the
  │       main process via sync IPC `plugins.getMergedManifestSync`
  │       └─ merges plugin IPC channels into whitelist (fail-closed: core only)
  │
  ├─ initHandlerBeforeSettingLoad()       ← core IPC handlers
  └─ PluginManager.loadAll(context)       ← prepares only: registers lazy connector proxies + forwarding IPC placeholders, forks nothing (#317)
      └─ first real need (IPC message, connector method call, or first HTTP request under a manifest `expressPrefix`) forks the child; context.projectRequire available for external plugin npm deps
```

### Runtime Flow

```
User creates SSH connection
  → SessionService.create(profile, 'SSH_TERMINAL')
    → registry.getBundledPlugin('SSH_TERMINAL')  ← bundled plugin found
      (the external map only holds runtime-installed plugins)
    → no sessionFactory on the plugin entry → createPluginSession()
    → new PluginSession(profile, ..., channels, profileData, secretStorage)
      → PluginSession.open()
        → resolveSecretToConfig()  ← resolve secrets before IPC
        → ipcRenderer.send('session.open.terminal.ssh', data)
          → preload.js checks whitelist (includes plugin channels) ✓
          → plugin backend handler receives event ✓
          → SshTerminalSession connects via ssh2 ✓
          → output streams back via 'terminal.output' ✓
```

### How Backend Code Loads (child process)

Backend code runs in a Node.js child process of its own, forked by the app. It is loaded at runtime via `require()` inside that child.

```
electronMain.js
  │
  ├─ app.on('ready')
  │   │
  │   ├─ initPluginHandler(log, platform)   ← back/src/adapter/ipc/pluginHandler.js
  │   │   └─ constructs the manager: new PluginManager(<repo>/back, log, { ipc: ipcMain })
  │   │      (electronMain.js only calls initPluginHandler(log, platform); all manager setup happens there)
  │   ├─ pluginManager.discover()
  │   │   └─ for each directory in plugins/:
  │   │       ├─ read manifest.json
  │   │       ├─ validate fields (id, category, profileType)
  │   │       └─ store in plugins Map
  │   │
  │   ├─ pluginManager.writeMergedManifest()
  │   │   └─ combine all plugin ipc channels → plugins/generated-plugin-manifest.json
  │   │      (served to the sandboxed preload via sync IPC; preload never reads files)
  │   │
  │   ├─ new BrowserWindow({ preload: 'preload.js' })
  │   │
  │   ├─ initHandlerBeforeSettingLoad()   ← core handlers (non-plugin)
  │   │
  │   └─ pluginManager.loadAll(context)        ← forks nothing: lazy connector proxy + IPC placeholders per enabled plugin (#317)
  │       └─ first real need for a plugin (IPC message / createConnector() method call / first HTTP request under its `expressPrefix`, #320):
  │           └─ PluginRuntimeHost.start()      ← single-flight: concurrent first needs share one fork
  │               └─ child_process.fork(... --permission ...)
  │                   └─ in the child:
  │                       ├─ require(<plugin dir>/backend/index.js)   ← Node.js dynamic require
  │                       ├─ backendModule.createRoutes(context)      ← frozen capability context
  │                       │  (`register` is the legacy alias, kept while plugins migrate)
  │                       └─ IPC registration/invocation is proxied to the app process
```

**Key points about backend loading:**

- `require()` happens **in the child**. The app process never loads plugin backend code; it only talks to the child over the runtime message channel (`protocol.js`), so a backend that calls `process.exit()` takes down a plugin, not the app.
- `createRoutes()` (`register` is the legacy alias, kept while plugins migrate) receives a frozen capability context. There is **no** live `ipcMain`, `expressApp`, `terminalMap`, `sessionRegistry`, `runtimeAPI` or `knownHostsService` object in the child — every one of those keys is a child-side proxy or a snapshot (table below).
- IPC registration and invocation are proxied to the app process: the child announces `handle`/`on` per channel, the app process registers the real handler, and a call is forwarded with the result posted back.
- Those channels are wrapped by the audit layer at boot (`back/src/runtime/execution/entries/ipc.js`): every call is recorded as `ingress → result`. The caller is derived from the channel name — channels prefixed `plugin` get `caller: "plugin"`, everything else (including the usual `session.*` / `fe.*` plugin channels) gets `caller: "ipc"`. Plugin channels are not in the policy verb table (`ENTRY_VERBS` in `back/src/runtime/policy/action.js` unless they are core channels like `plugins.list`), so they audit as verb `unknown` (effect unknown). If a channel needs a meaningful verb (and therefore effect/fail-closed behaviour), add it to `ENTRY_VERBS`.
- A channel is refused unless the manifest declares it (`PLUGIN_CHANNEL_DENIED`) or the app process already has a listener for it (`PLUGIN_CHANNEL_TAKEN`) — one plugin cannot receive another plugin's traffic.
- If a plugin's `backend/index.js` has syntax errors or missing dependencies, `require()` throws in the child and that plugin is skipped (other plugins continue loading); the child is SIGKILLed and the reason is logged.
- A child that has not reported `ready` within 10 s fails with `PLUGIN_RUNTIME_TIMEOUT` and is SIGKILLed (`host.js`); if it dies later, every in-flight call rejects with `PLUGIN_RUNTIME_EXITED` and its terminals/sessions are released.
- A backend that stays **completely idle** — no session, no in-flight IPC/session/terminal/express/connector request, no renderer subscription beyond the lazy placeholder — for `general.pluginIdleReapSeconds` (default 300 s, `0` or negative disables) is stopped through the same `stop()` path (shutdown → 2 s grace → SIGKILL) and forked again on the next need (#319). The lazy placeholders stay installed and the connector type is re-armed behind a lazy proxy, so the same channel wakes the plugin; **nothing is replayed** — old sessions are unregistered first. Do not keep authoritative state only in backend memory across idle periods: after a reap the new child starts from registration-time inputs. Measured before/after numbers: [`plugin-startup-baseline.md`](plugin-startup-baseline.md).

**What each context key actually is in the child** (measured against `pluginRuntime/child.js`, `host.js`, `sandbox.js`):

| context key | shape in the child | can | cannot |
|---|---|---|---|
| `logger` | wrapper that posts `{t:'log', level, parts}` | `info` / `warn` / `error` / `debug` into the app log | touch the log file |
| `ipcMain` | shim; `handle()` / `on()` / `removeAllListeners()` only | register a declared channel; `event.sender.send(channel, payload)` when the manifest declares that channel | `handleOnce`, `off`, `once`, a real `WebContents` (the `sender` object has only `send`) |
| `projectRequire` | restricted `require` | Node builtins in `BUILTINS` (`path fs fs/promises os crypto events stream url util zlib buffer string_decoder timers assert querystring`) plus anything listed in `manifest.dependencies` | the privileged builtins (`child_process net http https tls dns dgram worker_threads`) unless declared, and any module not declared — the error names the module, e.g. `Module "ws" is not allowed — add it to manifest dependencies` |
| plain `require` | Node's own `require` (only `electron` is intercepted) | resolve modules from the plugin directory and the project's `node_modules`; `require('electron')` returns `{ ipcMain, shell.openPath }` | read files outside the `--allow-fs-read` list, write outside the tmp dir, spawn processes (`--permission` denies `child_process`) |
| `secretService()` | snapshot taken at boot | `secrets` (only types listed in `manifest.secretTypes`; **empty array if you declare none**), `findSecretById`, `findSecretByName` | read other secret types, write the store |
| `settings()`, `platform` | one snapshot fetched at boot via capability RPC | read | see later changes without a restart |
| `terminalMap` | child-side map + resizer (`terminalShim.js`) | register/report a terminal the child owns | iterate the app's terminals |
| `sessionRegistry` | child-side proxy (`sessionShim.js`) | register/unregister sessions it created | look up sessions from other plugins |
| `runtimeAPI` | child-side (`createRuntimeAPI`), module-gated | `registerConnector`, `registerConfigResolver`, `createConnector` | reach the app-process object |
| `knownHostsService` | proxy with a local snapshot (`knownHostsMatch.js`) | synchronous `verify()` against the snapshot; `add` / `list` / `filePath` over RPC | decide on an address you have not pinned yet — until the first snapshot lands `verify()` answers `UNKNOWN`, and the ssh connector treats that as fail-closed |
| `expressApp` | child-side express app; routes are registered in the app process under the plugin's `/api/` prefix | `get` / `post` / … on the child app | serve HTTP itself, register an unprefixed route |
| `proxyService`, `proxyTunnel` | capability RPC to the host (#339-B) | `proxyTunnel(log)` / instance with `createProxyConnection(proxy, host, port, secretRepo)` returning a real socket in the child (main opens the tunnel via ProxyService and forwards it on a one-shot local endpoint); `proxyService.proxies` config list (snapshot refreshed at boot/between opens) | reach the host's ProxyService object, pass a live socket across the boundary, or resolve proxy credentials in the child — main resolves the proxy secret from its own manifest-filtered list; with no ProxyService injected the tunnel call rejects cleanly with `PLUGIN_CAPABILITY_NOT_IMPLEMENTED` |

Context key order matches `PluginManager._externalPluginContext()`; there is no `appRoot` in the child.

```
PluginManager.loadAll(context)
  │
  ├─ plugins/ssh-terminal (bundled)
  │   └─ loadAll registers a lazy connector proxy + IPC placeholders (no fork, #317)
  │       └─ first need → PluginRuntimeHost.start()  → child_process.fork(--permission …)
  │       ├─ require('<repo>/plugins/ssh-terminal/backend/index.js')  (in the child)
  │       └─ createRoutes({ ipcMain: <shim>, logger, projectRequire, … })
  │           └─ ipcMain.on('session.open.terminal.ssh', handler)
  │               └─ app process registers the real listener (audited, channel must be declared)
  │
  ├─ ~/.yaet/plugins/my-terminal (external, non-conflicting id)
  │   └─ … same path; ids that collide with a bundled plugin are SKIPPED, never override
  │
  └─ … one child per plugin: N plugins = N + 1 processes (the MCP probe printed ten)
```

**Watching a single child.** There is no switch that runs a bare plugin child — `YAET_PLUGIN_ID` is set by the transport for identity only, and the loader always goes through `PluginRuntimeHost`. Three ways to see what actually started:

```bash
# 1. the app log line per plugin, with the real pid
grep "\[pluginRuntime\]" ~/.yaet/logs/*.log | tail        # or the terminal the app was started from

# 2. the sandbox flags the child really got (not what the code planned)
pid=$(grep -lz "^YAET_PLUGIN_ID=ssh-terminal$" /proc/[0-9]*/environ 2>/dev/null | sed 's#/proc/##;s#/environ##' | head -1)
tr '\0' '\n' < /proc/$pid/cmdline | grep -- '^--allow' | sed 's#^#  #'
```

### How Frontend Code Loads

**Bundled plugins** have their `.ts` files compiled into the Angular bundle via `tsconfig.app.json`.

**External plugins** ship a pre-built JS file (`frontend/index.js`) that runs inside a
**sandboxed iframe** (GitHub #289):

```
App starts → app.component.ts → ngOnInit()
  │
  ├─ PluginLoaderService.loadExternalPlugins()
  │   ├─ Read ~/.yaet/plugins/generated-plugin-manifest.json (via IPC)
  │   │     ↳ regenerated on every start; a hand-edited copy never survives
  │   ├─ For each plugin where source === 'external':
  │   │   └─ Register metadata only (id, category, profileType,
  │   │      frontend.profileFormElement / sessionElement, ipc declarations)
  │   │      — the bundle is NOT executed in the app document any more
  │   │
  │   └─ When a profile/tab of that type opens:
  │       <app-external-plugin-frame> asks main for a frame session
  │       (plugins.frameSession) and loads
  │       <iframe sandbox="allow-scripts allow-same-origin"
  │               src="yaet-plugin://<id>/<token>/index.html">
  │       — a real origin per plugin, no preload, no app DOM, no app CSP
  │
  ├─ the plugin's custom element mounts inside the frame
  │   and talks to the host over postMessage
  │
  └─ host → plugins.rpc → main process gate → the declared channel's handler
```

**What a plugin sees inside its frame** (this is the whole API):

```js
window.electronAPI.invoke(channel, data)   // → Promise, only declared channels
window.electronAPI.send(channel, data)
window.electronAPI.on(channel, cb)         // only declared `on` channels
window.electronAPI.removeListener(channel, cb)
window.electronAPI.platform

// session mode: the element gets this, built from plain data
session = { id, profile: { getProfile(profileType) } }
```

There is no `document`/`window` relationship to the app (the frame is a different
origin: `window.parent.document` throws), no access to another plugin's frame, and
no preload bridge in subframes. Requests go through two gates: the
host checks the channel against your manifest, then the **main process** checks
again (`plugins.rpc`) — a manifest is a request, not a grant. `masterkey.*`,
`crypto.*`, `cipher.*`, `policy.*`, `get-api-token`, `local-file.open|save-temp`,
`tunnels.*`, `ai.*` and anything classified `privilege` are refused **even if your
manifest declares them**.

### Why the frame is served from a protocol, not `srcdoc`

`srcdoc` arrived first and was silently broken: a srcdoc document inherits the
app's CSP, which has no `'unsafe-inline'`, so the inline scripts (token, plugin
bundle, frame client) were all blocked and every external plugin died before it
could report ready — the frame showed "Plugin could not start". A `blob:` URL does
not help either: the blob belongs to the app's origin, which the sandboxed frame
cannot read.

So each plugin gets a real origin, `yaet-plugin://<pluginId>`, served by main
(`back/src/adapter/protocol/pluginProtocol.js`):

```
/<token>/index.html   shell — own CSP: default-src 'none'; script-src 'self'
/<token>/client.js    the frame client (back/src/runtime/plugin-frame/client.js)
/<token>/plugin.js    your bundle, hash-verified against the pin on every request
```

Measured, which is why the sandbox flags look the way they do:

| iframe | result |
|---|---|
| `sandbox="allow-scripts"` (opaque origin) | **scripts from a custom scheme never run** |
| `sandbox="allow-scripts allow-same-origin"` | scripts run; `window.parent.document` throws; no `electronAPI` preload leak |

`allow-same-origin` is therefore not a downgrade here: the origin is the plugin's
own, distinct from the app's, and `<token>` is random per attach and bound to one
plugin id, so one plugin cannot pull another's bundle even though `<script src>` is
not CORS-gated. The app CSP needs `frame-src 'self' yaet-plugin:` for any of this
to load (`front/src/index.html`).

**Why the difference?**

| Aspect | Backend | Frontend (Bundled) | Frontend (External) |
|---|---|---|---|
| Runtime | Node.js (**child process** under `--permission`) | renderer (app document) | renderer (**sandboxed iframe**) |
| Loading | `require()` in the child at fork time | compiled into the bundle | frame document, built at runtime |
| Trust | separate process, same OS user (see below) | app code | untrusted: declared channels only |
| Discovery | `PluginManager` scans `plugins/` and `~/.yaet/plugins/` | `tsconfig.app.json` | merged manifest (metadata only) |
| Registration | `ipcMain.on/handle()` in `createRoutes()` (a shim in the child; the app process registers the real handler) | `PluginRegistryService.register()` | registry entry + iframe host |
| npm deps | `context.projectRequire()` (manifest `dependencies`) | N/A | N/A |

### What is and is not isolated today

| | Isolated? |
|---|---|
| Plugin **frontend** | ✅ sandboxed iframe, no bridge of its own, declared channels only |
| Plugin **backend** | 🟡 every backend (bundled included) runs in its own child process under Node's `--permission` — fs reads limited to its own dir/`node_modules`/runtime/tmp, writes to tmp only, `child_process` refused (`ERR_ACCESS_DENIED`, asserted in `pluginSandbox.spec.js`). Network is **not** restricted; when the permission model is off the plugin is reported `sandboxed: false` and the app logs an error |
| Privileged builtins (`child_process`, `net`, `http`, `https`, `tls`, `dns`, `dgram`, `worker_threads`) | ⚠️ external plugins must declare them in `manifest.dependencies`; bundled plugins get them implicitly |

**Installing a plugin is still a trust decision, and the blast radius is
bounded (#306 D1 + D2)**: every plugin backend, bundled included, runs in its
own child process under Node's `--permission` model, so it can read only its own
directory, the project's `node_modules`, the runtime and its own temp dir, write
only that temp dir, and cannot spawn processes. It still runs as the same OS user
as the app. It is **not** a full sandbox: the network stays open on purpose
(`--allow-net`, plugins are network clients), so a plugin can still send out
whatever it is allowed to read —
which for a remote-desktop plugin includes live session data. When the permission
model is not in effect (for example a Node build without the flags), the plugin is
reported as `sandboxed: false` in `getPluginList()` and the main process writes an
error log; do not treat that as isolation. Do not call this "plugin security".

**Process runtime (#306 D1)**: every plugin backend, bundled included, runs in
its own child process instead of being `require()`d in main. This is the only
runtime for every plugin (bundled included, since #310) — there is no environment
variable, flag, or packaged/dev difference that moves a backend back into main,
and no fallback for a plugin that misbehaves under it (a plugin that cannot run
out of process does not run). In the process runtime the backend no longer receives live `ipcMain`,
`expressApp`, `terminalMap`, `sessionRegistry`, or `runtimeAPI` objects: `require('electron')` is shimmed,
IPC registration and invocation go through a main-process gate
(`pluginChannels.checkChannel()` + the privilege table), and only an explicit
capability list (`log.write`, `shell.openPath`, `webContents.send` for declared
`ipc.send` channels, secrets filtered by `secretTypes`, read-only `settings` and
`platform`) crosses the boundary.

Express routes are supported in the process runtime: the backend gets a real
`express()` app in its child process and registers routes on it, and the main
process forwards matching requests. A route must live under `/api/` (so it sits
behind the token gate), is exclusive per `(method, path)` (first registration
wins; a duplicate is refused with `PLUGIN_ROUTE_TAKEN`), receives the raw
multipart body stream (capped at 128 MiB, `PLUGIN_REQUEST_TOO_LARGE` beyond
that), and its response must eventually `end` (the child's shim sends the final
chunk on `end`).

Terminals and sessions are supported. `terminalMap.set(id, entry)` stays local
to the child (the real PTY/exec stream never crosses), while main stores a proxy
entry whose `callback/resize/close` are forwarded; `sessionRegistry.register()`
installs a proxy session in main (`EventEmitter`, `write/connect/close/resize`
go back as RPC) so `session_attach`/`SessionRegistry` keep working. Events cross
as `output`/`disconnect`/`error`/`shellClose` with only `{data, error, code}`.
`runtimeAPI` is a child-local registry: `registerConnector()` accepts only the
manifest's `profileType`, `createConnector()` builds the real session in the
child, and `getApprovalManager()` throws `PLUGIN_CAPABILITY_NOT_IMPLEMENTED` —
approvals have to happen in main. Connector factories registered this way are
mirrored into main's connector registry as a proxy: `registerConnector(type, …)`
is reported to main, which registers a lazy proxy session whose methods are RPCs
back into the child (`createConnector(type)` keeps working for the built-in AI
and the session tools). The type must equal the plugin's `profileType`, and a
type another plugin or core already registered is refused (`CONNECTOR_TAKEN`,
`CONNECTOR_TYPE_MISMATCH`) rather than overwritten. Once the child is gone every
method on such a session rejects with `PLUGIN_RUNTIME_GONE`. A plugin that opens its own sockets (e.g.
`spice-remote-desktop`'s local WS listener) still has to declare those modules
in `manifest.dependencies`; the process runtime does not bypass the allowlist.
This is **execution separation with a narrower file/process surface, not full
isolation**: the child runs under Node's permission model (`--permission`), so
it can read only its own plugin directory, the project's `node_modules`, the
plugin runtime itself and its own temporary directory, and it can write only
that temporary directory. `child_process` is denied. **Network access is still
reachable** — the Node permission model does not cover it. When the permission
model is not in effect (for example a Node build without the flags), the plugin
is reported as `sandboxed: false` in `getPluginList()` and the main process
writes an error log; do not treat that as isolation. Installing an external
plugin remains a full-trust act.

## Directory Structure

### Bundled Plugins (shipped with app)

```
plugins/
└── my-connection-type/
    ├── manifest.json              # Plugin metadata
    ├── backend/
    │   ├── index.js               # createRoutes(ctx) + id/profileTypes/createConnector(or createDesktop) — entry point
    │   └── my.connector.js        # Runtime connector (optional, can be inline)
    └── frontend/
        ├── my-electron.service.ts # Frontend IPC service
        └── my.plugin.ts           # Frontend registration
```

### External Plugins (user-installed at ~/.yaet/plugins/)

```
~/.yaet/plugins/my-connection-type/
├── package.json              # Optional: npm dependencies (auto-installed on startup)
├── manifest.json              # Plugin metadata
├── backend/
│   ├── index.js               # createRoutes(ctx) + id/profileTypes/createConnector(or createDesktop) — entry point
│   └── my.connector.js        # Runtime connector (self-contained; own node_modules or context.projectRequire)
└── frontend/
    └── index.js               # Pre-built JS bundle (Web Component)
```

See [`ext-plugins-example/webdav-file-explorer/`](../ext-plugins-example/webdav-file-explorer/) for a complete working example.

**Important**: the directory name MUST match `manifest.json → id`. PluginManager constructs backend path as `path.join(baseDir, id, backend)`.

### Self-Managed Dependencies

External plugins can declare npm dependencies in their own `package.json`. On startup, `PluginManager` detects the `package.json` and runs `npm install --ignore-scripts` in the plugin directory if `node_modules` is missing or out of date (scripts are never executed — postinstall hooks are blocked).

**When to use:**
- Your plugin needs a build-time dependency (e.g. `spice-client` for frontend bundling)
- You prefer self-contained dependency management over `context.projectRequire()`
- Your plugin has npm packages not available in the core application

**Example** (`~/.yaet/plugins/my-plugin/package.json`):
```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "some-runtime-pkg": "^1.0.0"
  },
  "devDependencies": {
    "some-build-tool": "^2.0.0"
  }
}
```

Both runtime (`dependencies`) and build-time (`devDependencies`) packages are installed. The frontend bundle should be pre-built before distribution — only runtime dependencies are needed for the backend at load time.

**Mix and match**: You can combine self-managed deps with `context.projectRequire()`. The plugin's own `node_modules` is checked first by Node.js `require()`, falling back to `projectRequire` for core packages.

## Writing a Plugin

### Step 1: Create manifest.json

```json
{
  "id": "my-connection",
  "name": "My Connection",
  "version": "1.0.0",
  "description": "Description of what this plugin does",
  "author": "Your Name",
  "category": "TERMINAL",
  "profileType": "MY_CONNECTION",
  "defaultPort": 22,
  "icon": "terminal",
  "enabled": true,
  "dependencies": [],
  "ipc": {
    "send": ["session.open.my-connection", "session.close.my-connection"],
    "invoke": [],
    "on": ["session.disconnect.my-connection"]
  },
  "backend": "./backend/index.js",
  "frontend": {
    "entry": "./frontend/index.js",
    "profileFormElement": "my-connection-profile-form"
  },
  "secretTypes": ["LOGIN_PASSWORD"],
  "supportedAuthTypes": ["N/A", "login", "secret"]
}
```

**Manifest fields:**

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique identifier (kebab-case) |
| `name` | Yes | Display name |
| `version` | Yes | Semver version |
| `category` | Yes | `TERMINAL`, `FILE_EXPLORER`, `REMOTE_DESKTOP`, or `CUSTOM` |
| `profileType` | Yes | Free-form string constant (e.g. `'MY_CONNECTION'`) — `ProfileType` is a plain `string` in `front/src/app/domain/profile/Profile.ts`; bundled constants look like `'SSH_TERMINAL'`, `'SAMBA_FILE_EXPLORER'` |
| `icon` | Yes | Material icon name |
| `enabled` | Yes | Whether the plugin loads on startup |
| `backend` | Yes | Path to the backend entry, relative to the plugin dir (default `./backend/index.js`) |
| `dependencies` | No | npm module names (besides Node builtins) that the manifest-restricted `projectRequire()` may load |
| `ipc.send` | No | IPC channels the plugin listens on (renderer → main) |
| `ipc.invoke` | No | IPC channels the plugin handles (renderer → main, request/response) |
| `ipc.on` | No | IPC channels the plugin sends (main → renderer) |
| `secretTypes` | No | Which secret types this plugin supports |
| `supportedAuthTypes` | No | `N/A`, `login`, `secret` |
| `expressPrefix` | No | Optional `/api/...` subtree (no params/wildcards, unique across plugins) whose **first HTTP request starts the lazy backend** (#320); without it, HTTP-only entry points must be woken by an IPC/connector need first |

### Step 2: Write the Backend

Create `backend/index.js`:

```javascript
const { MyConnector } = require('./my.connector');

const ID = 'my-connection';
const PROFILE_TYPES = ['MY_CONNECTION'];

// Capability: the factory the host / headless bootstrap registers in
// runtime/connectors/registry. Stateful services are injected via ctx.
function createConnector(ctx) {
  const opts = {
    proxyTunnel: ctx.proxyTunnel || null,
    knownHostsService: ctx.knownHostsService || null,
  };
  return (log, config) => new MyConnector(log, config, opts);
}

function resolveMaybe(value) {
  return typeof value === 'function' ? value() : value;
}

// Transport: the IPC channels behind a tab (GUI host only).
function createRoutes(context) {
  const { ipcMain, logger, terminalMap } = context;
  const api = resolveMaybe(context.runtimeAPI);

  // Make the connector resolvable by profile (runtime.getConnector / AI tools).
  if (api && typeof api.registerConnector === 'function') {
    api.registerConnector('MY_CONNECTION', createConnector(context));
  }

  const newSession = () => {
    if (api && typeof api.createConnector === 'function') return api.createConnector('MY_CONNECTION', logger);
    return createConnector(context)(logger);
  };

  ipcMain.on('session.open.my-connection', async (event, data) => {
    const session = newSession();

    // Wire up events
    session.on('output', ({ data: output }) => {
      event.sender.send('terminal.output', { id: data.id, data: output });
    });

    session.on('error', ({ error }) => {
      event.sender.send('error', { category: 'my-connection', id: data.id, error });
    });

    session.on('disconnect', ({ error }) => {
      event.sender.send('session.disconnect.my-connection', { id: data.id, error: !!error });
    });

    try {
      // Resolve proxy if needed (proxyService is the config repo getter)
      let proxy = null;
      if (data.proxyId && context.proxyService) {
        const proxies = resolveMaybe(context.proxyService);
        if (proxies?.proxies) {
          proxy = proxies.proxies.find(p => p.id === data.proxyId);
        }
      }

      // Resolve secrets if needed (restricted getter, filtered by secretTypes)
      const secretRepo = resolveMaybe(context.secretService);

      await session.connect({
        ...data.config,
        proxy,
        secretRepo,
        id: data.id,
      });

      // Register in session registry (for AI tools)
      const registry = resolveMaybe(context.sessionRegistry);
      if (registry) registry.register(data.id, 'my-connection', 'user', session);

      // Register in terminalMap (for shared terminalHandler.js resize/input)
      if (terminalMap) {
        terminalMap.set(data.id, {
          type: 'my-connection',
          process: session.conn,
          stream: session.stream,
          callback: (input) => session.write(input),
        });
      }
    } catch (error) {
      event.sender.send('error', {
        category: 'my-connection',
        id: data.id,
        error: error.message,
      });
    }
  });

  ipcMain.on('session.close.my-connection', (event, data) => {
    const registry = resolveMaybe(context.sessionRegistry);
    const entry = registry?.get(data.id);
    if (entry?.session) entry.session.close();
    registry?.unregister(data.id);
  });

  logger.info('[my-connection] routes registered');
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes };
```

**Context object available to plugins (`createRoutes(ctx)` / `createConnector(ctx)` / `createDesktop(ctx)`):**

| Property | Shape in the child (what you can rely on) | Description |
|---|---|---|
| `ipcMain` | shim: `handle` / `on` / `removeAllListeners` only | Register IPC handlers — **only for channels declared in the manifest's `ipc` section**; `event.sender` has only `send` |
| `logger` | wrapper posting to the app log (`info`/`warn`/`error`/`debug`) — not `electron-log` | Logging |
| `platform` | `{platform, arch, versions: {node, electron?, chrome?}}` — snapshot fetched at boot | Platform identity; no live services |
| `terminalMap` | child-local map + resizer, mirrored into main as a proxy | Shared terminal session map (for resize/input routing) |
| `sessionRegistry` | child-local proxy; `register()` installs a proxy session in main | Session tracking for AI tools |
| `runtimeAPI` | child-local registry, gated by the manifest's `profileType` | `registerConnector()` / `registerConfigResolver()` only for the manifest's declared `profileType` |
| `proxyService` | child-side object with a `proxies` list fetched from the host at boot and refreshed in the background between opens (#339-B) | Proxy **repository** (config entries) |
| `proxyTunnel` | `(log) => service` factory (also usable as an instance) whose `createProxyConnection(proxy, host, port, secretRepo)` returns a real socket in the child; main opens the tunnel and forwards it locally (#339-B). No ProxyService in the host ⇒ rejects `PLUGIN_CAPABILITY_NOT_IMPLEMENTED` | Tunnelling service (SOCKS/HTTP CONNECT) |
| `knownHostsService` | proxy with a local snapshot: sync `verify()`, RPC `add`/`list`/`filePath` | Pinned host-key store |
| `secretService` | `() => {secrets, findSecretById, findSecretByName}` — snapshot filtered by the manifest's declared `secretTypes` (**empty if you declare none**) | Secrets |
| `expressApp` | child-local `express()` app; routes must live under `/api/` | Backend REST API (for file explorers) |
| `settings` | `() => settings` — snapshot fetched at boot | App settings (read-only) |
| `projectRequire` | Function | `require()` restricted to Node builtins + modules listed in the manifest's `dependencies` (privileged builtins included) |
| `appRoot` | **absent** for every plugin | The child has no project-root handle; resolve paths from `__dirname` or the manifest |

### Step 3: Write the Runtime Connector

Create `backend/my.connector.js`:

```javascript
const { EventEmitter } = require('events');

class MyConnector extends EventEmitter {
  constructor(log, config = {}, opts = {}) {
    super();
    this.log = log;
    this._config = config;   // resolved profile config (host/port/credentials)
    this._opts = opts;       // { proxyTunnel, knownHostsService }
    this.conn = null;
    this.stream = null;
  }

  async connect(options) {
    // npm deps: declare them in the plugin's package.json, or list them in the
    // manifest `dependencies` and receive ctx.projectRequire via the factory.
    const { SomeClient } = require('some-npm-package');
    const { host, port, /* ... */ } = options;

    // Establish connection using your protocol library
    this.conn = await createConnection({ host, port });
    this.stream = this.conn;

    // Forward output events
    this.conn.on('data', (data) => {
      this.emit('output', { data: data.toString() });
    });

    this.conn.on('close', () => {
      this.emit('disconnect', { error: false });
    });
  }

  async write(data) {
    if (this.stream) {
      this.stream.write(data);
      return true;
    }
    return false;
  }

  async resize(cols, rows) {
    // Protocol-specific resize
  }

  async close() {
    if (this.conn) {
      this.conn.end();
      this.conn = null;
      this.stream = null;
    }
  }
}

module.exports = { MyConnector };
```

**Important**: The factory signature is `(log, config) => connector`. Anything else the connector needs (e.g. `ctx.projectRequire`, `ctx.proxyTunnel`, `ctx.knownHostsService`) is closed over in `createConnector(ctx)` and passed as `opts` — do not add extra positional arguments, the host/registry always calls the factory with `(log, config)`. External plugins resolve npm deps from their own `node_modules` (auto-installed from `package.json`) or through the manifest-restricted `ctx.projectRequire()`.

### Step 4: Write the Frontend

For **external plugins**, create `frontend/index.js` — a pre-built JS bundle that registers a Web Component:

```javascript
class MyConnectionProfileForm extends HTMLElement {
  constructor() {
    super();
    this._shadow = this.attachShadow({mode: 'open'});
  }

  connectedCallback() {
    this._shadow.innerHTML = `
      <style>
        :host { display: block; padding: 16px; }
        .form-field { margin-bottom: 12px; }
        label { display: block; font-size: 12px; color: #999; margin-bottom: 4px; }
        input { width: 100%; padding: 8px; border: 1px solid #444; border-radius: 4px;
                background: #1e1e1e; color: #fff; box-sizing: border-box; }
      </style>
      <div class="form-field">
        <label>Host</label>
        <input type="text" id="host" placeholder="hostname or IP" />
      </div>
      <div class="form-field">
        <label>Port</label>
        <input type="number" id="port" value="22" />
      </div>
    `;
  }

  setForm(form) { /* pass form data to the element */ }
  setProfile(profile) { /* pass profile data to the element */ }
}

// Register the custom element
customElements.define('my-connection-profile-form', MyConnectionProfileForm);

// Expose metadata for the host app
// Key MUST be __<ID>_PLUGIN__ where ID = manifest.id with hyphens → underscores, uppercased
window.__MY_CONNECTION_PLUGIN__ = {
  manifest: { id: 'my-connection', category: 'TERMINAL', profileType: 'MY_CONNECTION' },
  profileFormElement: 'my-connection-profile-form',
};
```

**Auth integration**: The core provides a reusable `<app-auth-form>` component for auth type selection (None / Login / Secret). External plugins declare `supportedAuthTypes` and `secretTypes` in their manifest — the app automatically renders the auth component below the Web Component form. The Web Component only needs to handle plugin-specific fields (like URL for WebDAV).

**Alternatively**, for terminal-type plugins, you can skip the custom element and reuse the shared `RemoteTerminalProfileFormComponent` — no frontend code needed at all. The external-terminal branch in `profile-form.component.html` (`@else if (isExternalTerminalPlugin())` → `<app-remote-terminal-profile-form>`) handles this automatically for external terminal plugins.

#### Frontend contract (external plugins, after #289)

Your element runs **inside a sandboxed iframe** served from `yaet-plugin://<id>`,
not in the app document:

- no access to the app's DOM or its `window` (`window.parent.document` throws),
  and no access to another plugin's frame (different origin + per-attach token)
- `localStorage`/`IndexedDB` exist but belong to **your plugin's origin**: they
  survive reloads and are shared by all frames of the same plugin
- `window.electronAPI` exists, but it is the frame shim — `invoke` / `send` /
  `on` / `removeListener` / `platform`, backed by `postMessage`
- every channel you call must be declared in `manifest.json`, in the matching
  kind (`ipc.invoke`, `ipc.send`, `ipc.on`); an undeclared call is refused with
  `PLUGIN_CHANNEL_DENIED`
- some channels are never available to a plugin, declared or not
  (`masterkey.*`, `crypto.*`, `cipher.*`, `policy.*`, `get-api-token`,
  `local-file.open|save-temp`, `tunnels.*`, `ai.*`, and anything whose verb is
  classified `privilege`) — those come back `PLUGIN_CHANNEL_FORBIDDEN`
- session mode: your element's `setSession()` receives plain data —
  `{ id, profile: { getProfile(type) } }` — not the app's live `Profile` object.
  Anything you need beyond that must travel via your own declared channels
- form mode: keep `setForm(value)` / `getForm()`; the host asks for the value
  over the bridge, and a `change` event on your element tells it to pull

Pointers for debugging: a blank tab means your element was never defined or
threw during mount — the frame reports `plugin:error` and the host renders it in
the tab. Open DevTools and switch the frame context to see your own console.

### Step 5: Register the Plugin

For **external plugins**, registration happens automatically:
1. `PluginManager` discovers the plugin in `~/.yaet/plugins/<id>/`
2. The merged manifest (regenerated every start) is read over IPC — metadata only
3. `PluginLoaderService` registers id / category / profileType / element names /
   declared channels; **your bundle is not executed in the app document**
4. `PluginRegistryService.registerExternalPlugin()` stores the plugin info
5. When a frame opens, main serves `frontend/index.js` over `yaet-plugin://`,
   hash-verified against the pin taken at enable time

For **bundled plugins**, create `frontend/my.plugin.ts`:

```typescript
import { Injector } from '@angular/core';
import { PluginRegistryService } from '../../../front/src/app/plugin/services/plugin-registry.service';
import { ProfileCategory } from '../../../front/src/app/domain/profile/Profile';
import { TerminalComponent } from '../../../front/src/app/components/terminal/terminal.component';

// ProfileType is a plain string — plugins define their own constant
const MY_CONNECTION = 'MY_CONNECTION';

const MY_MANIFEST = {
  id: 'my-connection',
  name: 'My Connection',
  version: '1.0.0',
  category: ProfileCategory.TERMINAL,
  profileType: MY_CONNECTION,
  defaultPort: 22,
  icon: 'terminal',
  enabled: true,
  secretTypes: ['LOGIN_PASSWORD'],
  supportedAuthTypes: ['N/A', 'login', 'secret'],
};

// The generated barrel imports this as `register` and calls it with
// (registry, injector) — see scripts/generate-plugin-barrel.js.
export function register(registry: PluginRegistryService, _injector: Injector) {
  registry.register({
    manifest: MY_MANIFEST,
    profileFormComponent: TerminalComponent, // or a custom form
    sessionComponent: TerminalComponent,     // shared terminal view
  });
}
```

### Step 6: Wire into Core

For **external plugins**, no core changes are needed — the plugin is discovered automatically.

For **bundled plugins**, no core edits are needed either. `SessionService.create()` routes by `profileType` with no per-type `switch` to edit (see `front/src/app/services/session.service.ts`):

1. `LOCAL_TERMINAL` / `CUSTOM_PROFILE` (`'CUSTOM'`) → core sessions
2. bundled plugin found via `registry.getBundledPlugin(profileType)` → uses the plugin's `sessionFactory` if set, else generic `PluginSession`
3. external plugin found via `registry.getExternalPlugin(profileType)` → `Session` (if it provides `sessionElement`) or generic `PluginSession`
4. unknown type → generic `Session` fallback

So the only optional core-adjacent step is giving your bundled plugin a dedicated session by setting a **sessionFactory** in your `my.plugin.ts` (the pattern used by scp/ftp/samba/sftp/vnc plugins) — no `session.service.ts` edit, no `ProfileType` enum entry:

```typescript
// my.plugin.ts — alongside registry.register(...)
import { Profile } from '../../../front/src/app/domain/profile/Profile';
import { TabService } from '../../../front/src/app/services/tab.service';
import { MyElectronService } from './my-electron.service';
import { MySession } from './my-session'; // thin session wrapper, optional

const bundledPlugin = registry.getBundledPlugin?.(MY_CONNECTION); // if pre-registered elsewhere
// or simply pass sessionFactory through the register() options of your UI flow, e.g.:
bundledPlugin.sessionFactory = (profile: Profile, profileType: string) =>
  new MySession(profile, profileType, inject(TabService), inject(MyElectronService));
bundledPlugin.formControlName = 'myConnectionProfileForm';
bundledPlugin.profileField = MY_CONNECTION;
```

If you don't need a custom session class, skip this — the generic `PluginSession` (with your backend's IPC channels) already covers open/close/output routing.

## Packaging & Distribution

### External Plugin Packaging

External plugins are distributed as **directories** that users copy to `~/.yaet/plugins/<id>/`. There is no special archive format — just a folder with the correct structure.

#### Simple plugin (no build step)

For plugins like [`webdav-file-explorer`](../ext-plugins-example/webdav-file-explorer/) whose backend lives on Node builtins (its manifest still declares `["multer", "uuid", "yazl"]` for shared helpers) and that have no frontend build step:

```
my-plugin/
├── manifest.json
├── backend/
│   ├── index.js
│   └── my.connector.js
└── frontend/
    └── index.js          # Hand-written Web Component (no build needed)
```

**Distribution**: Zip the directory and share. Users extract to `~/.yaet/plugins/my-plugin/`.

#### Plugin with npm dependencies (self-managed)

For plugins that need npm packages for the backend (e.g. `ssh2`, `telnet-client`):

```
my-plugin/
├── package.json          # Declares npm dependencies
├── manifest.json
├── backend/
│   ├── index.js
│   └── my.connector.js
└── frontend/
    └── index.js
```

**How it works**: On startup, `PluginManager` detects `package.json` and runs `npm install --ignore-scripts` automatically if `node_modules` is missing or outdated. No manual install step needed by the user.

**Distribution**: Zip the directory **without** `node_modules/`. Users extract to `~/.yaet/plugins/my-plugin/`, and the app handles `npm install --ignore-scripts` on first launch.

#### Plugin with frontend build step

For plugins that have frontend dependencies (e.g. a JS library like `spice-client`), you need a build script to bundle everything into a single `frontend/index.js`:

```
my-plugin/
├── package.json          # devDependencies for build, optional dependencies
├── build.js              # Build script (concatenates sources into frontend/index.js)
├── manifest.json
├── src/
│   ├── my-profile-form.js
│   └── my-session.js
├── backend/
│   ├── index.js
│   └── my.connector.js
└── frontend/
    └── index.js          # Generated by build.js (do NOT hand-edit)
```

**Build script example** (from [`spice-remote-desktop/build.js`](../ext-plugins-example/spice-remote-desktop/build.js)):

```javascript
const fs = require('fs');
const path = require('path');

const SRC_DIR = path.resolve(__dirname, 'src');
const OUT_DIR = path.resolve(__dirname, 'frontend');

const files = [
  path.join(SRC_DIR, 'my-profile-form.js'),
  path.join(SRC_DIR, 'my-session.js'),
];

if (!fs.existsSync(OUT_DIR)) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

let bundle = '(function(){\n"use strict";\n\n';
for (const file of files) {
  bundle += fs.readFileSync(file, 'utf8');
  bundle += '\n\n';
}
bundle += '})();\n';

// Add plugin metadata
bundle += '\nwindow.__MY_PLUGIN_PLUGIN__ = {\n';
bundle += '  manifest: {\n';
bundle += '    id: "my-plugin",\n';
bundle += '    name: "My Plugin",\n';
bundle += '    category: "TERMINAL",\n';
bundle += '    profileType: "MY_PLUGIN",\n';
bundle += '    supportedAuthTypes: ["N/A", "login", "secret"],\n';
bundle += '    secretTypes: ["LOGIN_PASSWORD"],\n';
bundle += '  },\n';
bundle += '  profileFormElement: "my-profile-form",\n';
bundle += '};\n';

fs.writeFileSync(path.join(OUT_DIR, 'index.js'), bundle, 'utf8');
console.log('Built frontend/index.js (' + (bundle.length / 1024).toFixed(1) + ' KB)');
```

**package.json**:

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "build": "node build.js"
  },
  "devDependencies": {
    "some-frontend-lib": "^1.0.0"
  }
}
```

**Build workflow**:

```bash
# 1. Install build dependencies
npm install

# 2. Run build script
npm run build

# 3. The frontend/index.js is now ready for distribution
```

**Distribution**: Zip the directory including `frontend/index.js` but **excluding** `node_modules/`. Users extract to `~/.yaet/plugins/my-plugin/`. The app runs `npm install --ignore-scripts` on first launch to restore backend dependencies.

### Bundled Plugin Packaging

Bundled plugins ship with the app and are compiled into the Angular bundle at build time. No separate packaging is needed — just place the plugin directory under `plugins/` and it is automatically discovered on the next `npm run build` or `npm start`.

The build script `scripts/generate-plugin-barrel.js` scans all `plugins/*/manifest.json` files and generates `plugins/generated-plugin-registry.ts`, which statically imports all plugin modules.

### Distribution Summary

| Plugin Type | Build Step | Distribution | User Install |
|---|---|---|---|
| Simple external | None | Zip directory | Extract to `~/.yaet/plugins/<id>/` |
| External with deps | `npm install --ignore-scripts` (auto on startup) | Zip directory (no `node_modules/`) | Extract to `~/.yaet/plugins/<id>/` |
| External with frontend build | `npm run build` → `frontend/index.js` | Zip directory (include `frontend/index.js`, no `node_modules/`) | Extract to `~/.yaet/plugins/<id>/` |
| Bundled | `npm run build` (Angular build) | Git commit to `plugins/` | Ships with app |

## Troubleshooting: "my plugin does not run in the child"

The child differs from the old in-process world in three ways, and each one fails
in its own voice. Set `ID=<your plugin id>`, then match the message.

### 1. `Module "x" is not allowed — add it to manifest dependencies`

The backend asked `context.projectRequire('x')` for something the manifest never
declared. Declarations are per plugin, and privileged builtins (`child_process`,
`net`, `http`, `https`, `tls`, `dns`, `dgram`, `worker_threads`) need declaring
too — that is why the SPICE example carries `["ws", "find-free-ports", "net",
"tls"]`. Compare what the code asks for with what the manifest promises:

```bash
cd "$(dirname "$(readlink -f ~/.yaet/plugins/$ID/manifest.json)")"   # bundled: <repo>/plugins/$ID
python3 - <<'PY'
import json, glob, re
BUILTINS = {'path','fs','fs/promises','os','crypto','events','stream','url','util','zlib',
            'buffer','string_decoder','timers','assert','querystring'}
deps = set(json.load(open('manifest.json')).get('dependencies') or [])
used = set()
for f in glob.glob('backend/**/*.js', recursive=True):
    if f.endswith('.spec.js'):
        continue
    used |= set(re.findall(r"(?:projectRequire|pr)\(\s*['\"]([^'\"]+)", open(f).read()))
used -= BUILTINS        # always allowed, no declaration needed
print('declared:', sorted(deps))
print('used:', sorted(used))
print('declared-but-unused:', sorted(deps - used))
print('used-but-undeclared:', sorted(used - deps))
PY
```

Measured on the installed `s3-file-explorer`:

```
declared: ['multer', 'uuid', 'yazl']
used: ['multer', 'uuid', 'yazl']
declared-but-unused: []
used-but-undeclared: []
```

and on `plugins/winrm-terminal`:

```
declared: ['child_process', 'inspector', 'node-pty']
used: ['node-pty']
declared-but-unused: ['child_process', 'inspector']
used-but-undeclared: []
```

`used-but-undeclared` must be empty; `declared-but-unused` is noise, not a bug.

### 2. `ERR_ACCESS_DENIED` (or a `fs` read that silently returns odd data)

The child runs under Node's permission model (`--permission`) with a fixed
read list: the plugin directory, the project's `node_modules`, the runtime
directory, the plugin's tmp dir, plus `/etc/os-release`, `/etc/alpine-release`
and the known-hosts comparison module. Anything else — `~/.ssh`, your own data
directory, the repo outside those paths — is denied even when the file exists.
Read the *actual* flags off the running child rather than trusting the plan:

```bash
pid=$(grep -lz "^YAET_PLUGIN_ID=$ID$" /proc/[0-9]*/environ 2>/dev/null | sed 's#/proc/##;s#/environ##' | head -1)
tr '\0' '\n' < /proc/$pid/cmdline | grep -- '^--allow' | sed 's#^#  #'
```

Measured on a live `ssh-terminal` child:

```
  --permission
  --allow-fs-read=<repo>/plugins/ssh-terminal
  --allow-fs-read=<repo>/node_modules
  --allow-fs-read=<repo>/back/src/runtime/core/pluginRuntime
  --allow-fs-read=<tmp>/yaet-plugins/ssh-terminal
  --allow-fs-write=<tmp>/yaet-plugins/ssh-terminal
  --allow-fs-read=/etc/alpine-release
  --allow-fs-read=/etc/os-release
  --allow-fs-read=<repo>/back/src/runtime/services/knownHostsMatch.js
  --allow-fs-read=<repo>/back
```

To see the model's verdict without a plugin in the way:

```bash
ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron \
  --permission --allow-fs-read=$PWD \
  -e "try{require('fs').readFileSync('/etc/hostname');console.log('READ OK - model not active')}catch(e){console.log('denied',e.code)}"
# → denied ERR_ACCESS_DENIED
```

Keep the write side in the tmp dir (`context` gives you no other writable path);
`--allow-addons` is granted only when the manifest declares
`nativeDependencies`.

### 3. `undefined is not a function` / `Cannot read properties of undefined` on a host object

The plugin is still using a main-process object. The child's `ipcMain` has
`handle`, `on`, `removeAllListeners` and nothing else; its `event.sender` only
has `send`; `app`, `BrowserWindow`, `dialog`, `expressApp` are absent (only
`electron.ipcMain` and `electron.shell.openPath` survive the shim). Grep the
backend for the shapes that cannot work, then map them onto the capability
table above:

```bash
grep -rnE "require\(['\"]electron['\"]\)|app\.getPath|ipcMain\.(handleOnce|once|off|removeHandler)\(|new BrowserWindow|dialog\." \
  ~/.yaet/plugins/$ID/backend | grep -v '\.spec\.js'
```

Measured on the shipped plugins (these hits are fine — they use `ipcMain.handle`
from the shim; the grep exists to catch `handleOnce` / `app.getPath` style calls):

```
plugins/rdp-remote-desktop/backend/index.js:63:  ipcMain.handle('session.open.rd.rdp.wasm', …
plugins/serial-terminal/backend/index.js:34:  ipcMain.handle('serial.list-ports', …
plugins/ssh-terminal/backend/index.js:166:  ipcMain.handle('session.metrics.ssh', …
plugins/vnc-remote-desktop/backend/index.js:35:  ipcMain.handle('session.open.rd.vnc', …
```

If your plugin truly needs something the child does not have (the app's
own windows, a path outside the read list), that is a capability the runtime
does not offer yet. File it rather than reaching around the boundary.
(Proxies are covered: `proxyService` / `proxyTunnel` ride capability RPCs —
see the table above.)

---

## Checklist for New Plugins

### External Plugins (recommended)

- [ ] `manifest.frontend.profileFormElement` / `sessionElement` name the custom
      elements you define (the host mounts them inside the frame)
- [ ] every IPC channel you call is listed under `ipc.invoke` / `ipc.send` /
      `ipc.on` — undeclared channels are refused before they reach main
- [ ] privileged Node builtins (`child_process`, `net`, `http`, `https`, `tls`,
      `dns`, `dgram`, `worker_threads`) are declared in `manifest.dependencies`
      — note this is a **declaration, not a boundary**: the backend runs in its
      own child process under Node's `--permission`, which can only read its own
      directory, `node_modules`, the runtime and its tmp dir, and cannot spawn
      processes (the network stays open on purpose: `--allow-net`)
- [ ] `manifest.json` with correct `id`, `category`, `profileType`
- [ ] Directory name matches `manifest.id`
- [ ] `backend/index.js` exports `id`, `profileTypes`, `createConnector(ctx)` (or `createDesktop(ctx)`) and `createRoutes(ctx)` (`register` is only the legacy alias)
- [ ] Backend connector resolves npm deps from its own `node_modules` / `package.json`, or via manifest `dependencies` + `context.projectRequire()`
- [ ] Frontend `index.js` exposes `window.__<ID>_PLUGIN__` metadata
- [ ] IPC channels added to manifest `ipc` section
- [ ] Plugin works without any core code changes
- [ ] Plugin must be explicitly enabled by user (disabled by default for security)

### Bundled Plugins
- [ ] All of the above, plus:
- [ ] Choose a unique `profileType` string constant (no core enum — `ProfileType` is a plain `string`)
- [ ] Optional: `sessionFactory` on the plugin registration (or a dedicated session class) if the generic `PluginSession` isn't enough — no `SessionService.create()` edit needed (there is no per-type switch)
- [ ] Build passes (`npx ng build`)

## Notes

- **External plugin npm deps (option 1 — projectRequire)**: Use `context.projectRequire(moduleName)` to resolve npm packages from the project's `node_modules`. It only permits Node builtins plus the modules listed in the manifest's `dependencies`; anything else throws.
- **External plugin npm deps (option 2 — self-managed)**: Add `package.json` to your plugin directory. `PluginManager` runs `npm install --ignore-scripts` automatically on startup. This is useful for build-time dependencies (e.g. `spice-client`) or when you need packages not available in the core project. Both approaches can be mixed: `require()` resolves from the plugin's own `node_modules`, and `context.projectRequire()` resolves core-project packages declared in the manifest.
- **Session view sharing**: Terminal plugins (SSH, Telnet, Local, WinRM) all share `TerminalComponent` for the UI. External plugins reuse it automatically via `PluginSession`.
- **Profile form sharing**: `RemoteTerminalProfileFormComponent` is shared between SSH, Telnet, WinRM. External terminal plugins use it automatically via the external-terminal branch in `profile-form.component.html`.
- **Preload whitelist**: IPC channels are automatically added to the preload whitelist from the plugin manifest. No manual whitelist editing needed.
- **terminalMap**: If your plugin uses terminal output, register with `terminalMap` so the shared `terminalHandler.js` can route input/resize.
- **sessionRegistry**: Register sessions here for AI tool integration (`session_attach`, `session_send`, `session_read`, `session_close`, `session_list`).
- **Plugin id = directory name**: PluginManager constructs backend path as `path.join(baseDir, id, backend)`. The directory MUST match `manifest.id`.