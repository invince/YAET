# Extending the Terminal

This guide explains how to add new terminal connection types to YAET via the **plugin system**.

> **Plugin contract (2027 structure):** a backend declares its capability at module level —
> `createConnector(ctx)` for shells and file explorers, `createDesktop(ctx)` for remote desktops —
> and keeps IPC in `createRoutes(ctx)`. The headless host (`back/src/host/plugins/loader.js`) registers
> those factories into `runtime/connectors/registry`; the Electron host (`back/src/runtime/core/pluginHost.js`)
> invokes `createRoutes(ctx)` instead, which re-publishes the same factory through
> `ctx.runtimeAPI.registerConnector(...)` so `runtime.getConnector(profileId)` can build sessions.
> `register(ctx)` is only a legacy alias for `createRoutes(ctx)`.
> Reference implementations: `plugins/ssh-terminal`, `plugins/vnc-remote-desktop`,
> `ext-plugins-example/{s3-file-explorer,webdav-file-explorer,spice-remote-desktop}`.

## 1. Architecture Overview

YAET uses a plugin architecture for terminal backends:

```
plugins/<plugin-id>/
├── manifest.json          # Plugin metadata
├── backend/
│   ├── index.js           # Backend entry: createConnector/createDesktop + createRoutes
│   └── <type>.connector.js  # Connector class (extends EventEmitter)
└── frontend/              # (Optional) Angular components
```

- **Connector**: Handles the actual connection (SSH, Telnet, WinRM, etc.) and exposes `connect`, `write`, `resize`, `close`, `exec`.
- **Backend entry**: Exports `id`/`profileTypes`/`createConnector(ctx)` for the registry, and `createRoutes(ctx)` registers the IPC handlers for session lifecycle (`open`, `close`, `disconnect`) and re-publishes the factory through `RuntimeAPI` for profile-based (AI tool) lookups.
- **Manifest**: Declares plugin metadata, IPC channels, supported auth types, and frontend entry points.

## 2. Creating a New Terminal Plugin

### Step 1: Create the manifest

```json
{
  "id": "my-terminal",
  "name": "My Terminal",
  "version": "1.0.0",
  "description": "Custom terminal connection plugin",
  "category": "TERMINAL",
  "profileType": "MY_TERMINAL",
  "defaultPort": 22,
  "icon": "terminal",
  "enabled": true,
  "secretTypes": ["LOGIN_PASSWORD"],
  "supportedAuthTypes": ["N/A", "login", "secret"],
  "backend": "./backend/index.js",
  "ipc": {
    "send": ["session.open.terminal.my-terminal", "session.close.terminal.my-terminal"],
    "invoke": [],
    "on": ["session.disconnect.terminal.my-terminal"]
  }
}
```

Key fields:
- `profileType`: Unique identifier used by the frontend and AI tools (e.g. `SSH_TERMINAL`, `TELNET_TERMINAL`, `WIN_RM_TERMINAL`).
- `ipc.send` / `ipc.on`: IPC channels the plugin uses. Channels follow the pattern `session.<action>.terminal.<plugin-id>`.
- `category`: Must be `TERMINAL` for terminal plugins.

### Step 2: Implement the connector

Create `backend/my-terminal.connector.js`:

```javascript
const { EventEmitter } = require('events');

class MyTerminalSession extends EventEmitter {
  constructor(log, config) {
    super();
    this.log = log;
    this._config = config;
    this._connected = false;
    this._stream = null; // your connection handle
  }

  async connect(options) {
    const { host, port, username, password } = options;
    this.log.info(`Connecting to ${host}:${port}...`);

    // Establish your connection here
    this._stream = await createMyConnection({ host, port, username, password });
    this._connected = true;

    // Pipe data from connection to xterm
    this._stream.on('data', (data) => {
      this.emit('output', { data });
    });

    this._stream.on('error', (err) => {
      this.emit('error', { error: err.message });
    });

    this._stream.on('close', () => {
      this._connected = false;
      this.emit('disconnect', { error: null });
    });
  }

  write(data) {
    if (this._stream) this._stream.write(data);
  }

  async resize(cols, rows) {
    // Resize if supported by the connection type
  }

  async close() {
    if (this._stream) this._stream.end();
    this._connected = false;
  }

  async exec(command) {
    this.write(command + '\n');
    // Return stdout/stderr as needed
    return { stdout: '', stderr: '' };
  }
}

module.exports = { MyTerminalSession };
```

### Step 3: Implement the backend entry

Create `backend/index.js`:

```javascript
const { MyTerminalSession } = require('./my-terminal.connector');

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry, terminalMap, runtimeAPI } = context;

  // Re-publish the module-level factory through the runtime so
  // runtime.getConnector(profileId) can build MY_TERMINAL sessions (AI tools).
  const api = typeof runtimeAPI === 'function' ? runtimeAPI() : runtimeAPI;
  if (api && typeof api.registerConnector === 'function') {
    api.registerConnector('MY_TERMINAL', (log, config) => new MyTerminalSession(log, config));
  }

  // Handle session open
  ipcMain.on('session.open.terminal.my-terminal', async (event, data) => {
    const session = new MyTerminalSession(logger);

    session.on('output', ({ data: output }) => {
      event.sender.send('terminal.output', { id: data.id, data: output });
    });

    session.on('error', ({ error }) => {
      event.sender.send('error', { category: 'my-terminal', id: data.id, error });
    });

    session.on('disconnect', ({ error }) => {
      event.sender.send('session.disconnect.terminal.my-terminal', {
        id: data.id,
        error: !!error,
      });
    });

    try {
      // Resolve secrets
      const secretRepo = typeof context.secretService === 'function'
        ? context.secretService() : context.secretService;

      // Resolve proxy
      let proxy = null;
      if (data.proxyId && context.proxyService) {
        const proxies = typeof context.proxyService === 'function'
          ? context.proxyService() : context.proxyService;
        if (proxies?.proxies) proxy = proxies.proxies.find(p => p.id === data.proxyId);
      }

      await session.connect({
        ...data.config,
        proxy,
        secretRepo,
        id: data.id,
        rows: data.rows,
        cols: data.cols,
      });

      // Register in session registry
      const registry = typeof sessionRegistry === 'function'
        ? sessionRegistry() : sessionRegistry;
      if (registry) registry.register(data.id, 'my-terminal', 'user', session);

      // Register in terminalMap for shared resize/input routing
      if (terminalMap) {
        terminalMap.set(data.id, {
          type: 'my-terminal',
          process: session._stream,
          callback: (input) => session.write(input),
        });
      }
    } catch (error) {
      event.sender.send('error', {
        category: 'my-terminal',
        id: data.id,
        error: error.message,
      });
    }
  });

  // Handle session close
  ipcMain.on('session.close.terminal.my-terminal', (event, data) => {
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    const entry = registry?.get(data.id);
    if (entry?.session) entry.session.close();
    registry?.unregister(data.id);
  });

  logger.info('[my-terminal] Plugin registered');
}

/** Capability: module-level, registered by host/plugins/loader.js. */
function createConnector(ctx) {
  return (log, config) => new MyTerminalSession(log, config);
}

module.exports = {
  id: 'my-terminal',
  profileTypes: ['MY_TERMINAL'],
  createConnector,   // shells/file explorers; use createDesktop for remote desktops
  createRoutes,
};
```

### Step 4: npm dependencies

If your connector needs npm packages (e.g. `ssh2`, `node-pty`), use `context.projectRequire` from the backend entry:

```javascript
// projectRequire is a require() function rooted at the project's node_modules
const projectRequire = context.projectRequire;
const ssh2 = projectRequire('ssh2');
```

Do **not** use relative `require()` paths to `back/src/runtime/` internals — external plugins must be self-contained.

## 3. Context API

The `context` object passed to `createRoutes()` (and to `createConnector(ctx)` / `createDesktop(ctx)`) provides:

| Property | Type | Description |
|---|---|---|
| `ipcMain` | Restricted wrapper (`handle`/`on`/`removeHandler`/`removeAllListeners`) | Register IPC handlers — **only for channels declared in the plugin manifest's `ipc` section**; anything else is rejected |
| `logger` | `Logger` | Electron-log instance |
| `platform` | object | Platform services (`keyring`, …) |
| `terminalMap` | `Map` | Shared map for terminal resize/input routing |
| `sessionRegistry` | `() => SessionRegistry` | Register/list/unregister sessions |
| `runtimeAPI` | Restricted wrapper object (not a getter) | `registerConnector(type, factory)` / `registerConfigResolver(type, resolver)` — only for the manifest's declared `profileType` |
| `proxyService` | `() => {proxies: [...]}` | Proxy **repository getter** (config entries) |
| `proxyTunnel` | `(log) => ProxyService` | Tunnelling service (SOCKS/HTTP CONNECT), injected by the composition root |
| `knownHostsService` | `(log) => KnownHostsService` | Pinned host-key store, injected by the composition root |
| `secretService` | `() => {secrets, findSecretById, findSecretByName}` | Secrets filtered to the manifest's declared `secretTypes` |
| `expressApp` | `() => Express` | Shared REST app (file explorers) |
| `settings` | `() => Settings` | App settings (lazy-loaded) |
| `projectRequire` | `Function` | `require()` restricted to Node builtins + modules listed in the manifest's `dependencies` |
| `appRoot` | `string` | Absolute path to the project root |

**Important**: `sessionRegistry`, `proxyService`, `secretService`, `expressApp`, and `settings` are **getter functions** — call them to get the actual value. `runtimeAPI` is a restricted wrapper object, not a getter (the examples still defensively accept either shape). `projectRequire` is the require function itself — use it directly.

## 4. AI Tool Integration

Declaring `profileTypes: ['MY_TERMINAL']` + `createConnector(ctx)` makes the connector available to every consumer
through the registry — MCP, ACP, the CLI and the built-in AI all build sessions the same way:

- `session_attach` with `profileId` of a `MY_TERMINAL` profile — opens a PTY through your connector
- `session_send` / `session_read` / `session_list` / `session_close` — work with any registered connector
- `yaet_profiles` — lists it alongside the other terminal profiles

The factory signature is `(log, config) => ConnectorInstance`, where `config` is the resolved profile configuration
(host, port, credentials already resolved from secrets). Note that the AI used to call these tools
`terminal_open` / `session_write`; those names were removed in the 2027 refactor.

## 5. Plugin Locations

- **Bundled**: `plugins/<id>/` — shipped with the app
- **External**: `~/.yaet/plugins/<id>/` — user-installed, disabled by default (must be explicitly enabled). Conflicts with bundled plugin IDs are skipped for security.

External plugins must be self-contained. They cannot `require()` runtime internals (`back/src/**`) via relative paths. Use `context.projectRequire()` for npm dependencies.

## 6. Example

See `plugins/ssh-terminal/` for a complete bundled example, or `ext-plugins-example/` for external plugin examples (note: an external plugin whose id conflicts with a bundled one is skipped, never overrides).
