# Extending Remote Desktop

This guide explains how to add new remote desktop connection types to YAET via the **plugin system**.

> **Note**: The SPICE examples below are from the external plugin ([`ext-plugins-example/spice-remote-desktop/`](../ext-plugins-example/spice-remote-desktop/)), which is not bundled with YAET. Use it as a reference when building your own remote desktop plugin.

> **Plugin contract (2027 structure):** a backend declares its capability at module level —
> `createConnector(ctx)` for shells and file explorers, `createDesktop(ctx)` for remote desktops —
> and keeps IPC in `createRoutes(ctx)`. The headless host (`back/src/host/plugins/loader.js`) registers
> those factories into `runtime/connectors/registry` (`registerConnector` / `registerDesktop`); the Electron host
> (`back/src/runtime/core/pluginHost.js`) invokes `createRoutes(ctx)` instead. A desktop whose session is
> bound to a renderer channel (RDP) ships `createRoutes` only.
> Reference implementations: `plugins/ssh-terminal`, `plugins/vnc-remote-desktop`,
> `ext-plugins-example/{s3-file-explorer,webdav-file-explorer,spice-remote-desktop}`.

## 1. Architecture Overview

YAET uses a plugin architecture for remote desktop backends:

```
plugins/<plugin-id>/
├── manifest.json          # Plugin metadata
├── backend/
│   ├── index.js           # Backend entry: createConnector/createDesktop + createRoutes
│   └── <type>.connector.js  # Connector class (extends EventEmitter)
└── frontend/              # (Optional) Angular components
```

- **Desktop**: Handles the actual connection (VNC WebSocket proxy, RDP spawn/IronRDP, SPICE proxy) and emits `connected`, `disconnected`, `error` events.
- **Backend entry**: Exports `id`/`profileTypes`/`createDesktop(ctx)` for the desktop registry, and `createRoutes(ctx)` registers the IPC handlers for session lifecycle (`open`, `disconnect`).
- **Manifest**: Declares plugin metadata, IPC channels, and frontend entry points.

## 2. Creating a New Remote Desktop Plugin

### Step 1: Create the manifest

```json
{
  "id": "spice-remote-desktop",
  "name": "SPICE Remote Desktop",
  "version": "1.0.0",
  "description": "SPICE remote desktop connection plugin",
  "category": "REMOTE_DESKTOP",
  "profileType": "SPICE_REMOTE_DESKTOP",
  "icon": "desktop_windows",
  "enabled": true,
  "backend": "./backend/index.js",
  "ipc": {
    "send": [],
    "invoke": ["session.open.rd.spice"],
    "on": ["session.connect.rd.spice", "session.disconnect.rd.spice"]
  }
}
```

Key fields:
- `category`: Must be `REMOTE_DESKTOP` for remote desktop plugins.
- `profileType`: Unique identifier (e.g. `VNC_REMOTE_DESKTOP`, `RDP_REMOTE_DESKTOP`).
- `ipc.invoke`: For async handlers that return a value (like VNC returning `proxyPort`).
- `ipc.send`: For fire-and-forget handlers (like RDP spawning `mstsc`).
- `ipc.on`: For events sent back to the renderer.

### Step 2: Implement the connector

Create `backend/spice.connector.js`:

```javascript
const EventEmitter = require('events');

class SpiceDesktop extends EventEmitter {
  constructor(log, config) {
    super();
    this.log = log;
    this.config = config; // { host, port, ... }
    this._connection = null;
  }

  async connect() {
    const { host, port } = this.config;
    this.log.info(`Connecting to SPICE server at ${host}:${port}...`);

    // Establish your connection here
    this._connection = await createSpiceConnection({ host, port });

    this._connection.on('ready', () => {
      this.emit('connected');
    });

    this._connection.on('close', () => {
      this.emit('disconnected');
    });

    this._connection.on('error', (err) => {
      this.emit('error', err.message);
    });

    // Return any data the frontend needs (e.g. proxy port for WebSocket)
    return { proxyPort: 5901 };
  }

  async disconnect() {
    if (this._connection) {
      this._connection.close();
      this._connection = null;
    }
  }
}

module.exports = { SpiceDesktop };
```

### Step 3: Implement the backend entry

Create `backend/index.js`:

```javascript
const { SpiceDesktop } = require('./spice.connector');

const sessionSenders = new Map();

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry } = context;

  // Handle session open (invoke — returns proxyPort to frontend)
  ipcMain.handle('session.open.rd.spice', async (event, { id, host, port }) => {
    sessionSenders.set(id, event.sender);
    const desktop = new SpiceDesktop(logger, { host, port });

    desktop.on('connected', () => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('session.connect.rd.spice', { id });
    });

    desktop.on('disconnected', () => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('session.disconnect.rd.spice', { id });
    });

    desktop.on('error', (error) => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('error', { category: 'spice', id, error });
    });

    const result = await desktop.connect();
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    if (registry) registry.register(id, 'spice', 'user', desktop);
    return result.proxyPort;
  });

  // Handle session disconnect (fire-and-forget)
  ipcMain.on('session.disconnect.rd.spice', (event, { id }) => {
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    const entry = registry ? registry.get(id) : null;
    const desktop = entry ? entry.session : null;
    if (desktop) desktop.disconnect();
    if (registry) registry.unregister(id);
    sessionSenders.delete(id);
  });

  logger.info('[spice-remote-desktop] Plugin registered');
}

/** Capability: module-level, registered by host/plugins/loader.js. */
function createDesktop(ctx) {
  return (log, config) => new SpiceDesktop(log, config);
}

module.exports = {
  id: 'spice-remote-desktop',
  profileTypes: ['SPICE_REMOTE_DESKTOP'],
  createDesktop,   // desktops use createDesktop; shells/file explorers use createConnector
  createRoutes,
};
```

## 3. IPC Patterns

Remote desktop plugins use two IPC patterns:

### Invoke (async, returns value)
Used when the frontend needs a return value (e.g. VNC proxy port):
```javascript
ipcMain.handle('session.open.rd.vnc', async (event, data) => {
  const proxyPort = await desktop.connect();
  return proxyPort; // returned to frontend via ipc.invoke()
});
```

### Send (fire-and-forget)
Used when no return value is needed (e.g. RDP spawning mstsc):
```javascript
ipcMain.on('session.open.rd.rdp', (event, { hostname, options }) => {
  spawn('mstsc', [`/v:${hostname}`]);
});
```

## 4. Context API

The `context` object passed to `createRoutes()` (and to `createDesktop(ctx)`) provides:

| Property | Type | Description |
|---|---|---|
| `ipcMain` | Restricted wrapper (`handle`/`on`/`removeHandler`/`removeAllListeners`) | Register IPC handlers — **only for channels declared in the plugin manifest's `ipc` section**; anything else is rejected |
| `logger` | `Logger` | Electron-log instance |
| `platform` | object | Platform services (`keyring`, …) |
| `sessionRegistry` | `() => SessionRegistry` | Register/list/unregister sessions |
| `runtimeAPI` | Restricted wrapper object (not a getter) | `registerConnector(type, factory)` / `registerConfigResolver(type, resolver)` — only for the manifest's declared `profileType` |
| `projectRequire` | `Function` | `require()` restricted to Node builtins + modules listed in the manifest's `dependencies` |
| `settings` | `() => Settings` | App settings (lazy-loaded) |

## 5. Frontend Integration

### VNC pattern (WebSocket proxy)
The VNC plugin returns a `proxyPort` from `connect()`. The frontend creates a noVNC `RFB` instance connected to `ws://localhost:${proxyPort}`:

```typescript
// In your Angular service
const proxyPort = await window.electronAPI.invoke('session.open.rd.vnc', { id, host, port });
const rfb = new RFB(vncCanvas, `ws://localhost:${proxyPort}`);
```

### RDP pattern (external process / embedded client)
On Windows the RDP plugin spawns `mstsc` directly (no frontend session needed). On Linux/macOS it serves an
embedded IronRDP (WASM) client through `session.open.rd.rdp.wasm`, backed by the WS→TCP bridge in `rdp.proxy.js`.
RDP therefore exports **no** runtime capability — only `createRoutes` — because its session is bound to a renderer channel.

```typescript
// In your Angular service
window.electronAPI.send('session.open.rd.rdp', { hostname, options: { fullscreen: true } });
```

### Custom pattern
For protocols that need a custom frontend (like SPICE), create an Angular component that:
1. Sends IPC to open the session
2. Renders the remote desktop stream in a canvas
3. Handles keyboard/mouse input

## 6. Plugin Locations

- **Bundled**: `plugins/<id>/` — shipped with the app
- **External**: `~/.yaet/plugins/<id>/` — user-installed, disabled by default (must be explicitly enabled). Conflicts with bundled plugin IDs are skipped for security.

## 7. Examples

- `plugins/vnc-remote-desktop/` — WebSocket-to-TCP proxy pattern (invoke + return proxyPort)
- `plugins/rdp-remote-desktop/` — External process spawn pattern (fire-and-forget)
