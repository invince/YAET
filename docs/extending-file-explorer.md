# Extending the File Explorer

This guide explains how to add new remote file system protocol support (e.g., WebDAV, S3) to the YAET File Explorer via the **plugin system**.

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

YAET uses a plugin architecture for file explorer backends:

```
plugins/<plugin-id>/
├── manifest.json          # Plugin metadata
├── backend/
│   ├── index.js           # Backend entry: createConnector/createDesktop + createRoutes
│   └── <type>.connector.js  # Connector class (extends EventEmitter)
└── frontend/              # (Optional) Angular components
```

- **Connector**: Handles file operations (list, read, write, delete, rename) and emits events.
- **Backend entry**: Exports `id`/`profileTypes`/`createConnector(ctx)` for the registry, and `createRoutes(ctx)` registers the IPC handlers plus Express REST endpoints for file upload/download and re-publishes the factory through `RuntimeAPI` for profile-based (AI tool) lookups.
- **Manifest**: Declares plugin metadata, IPC channels, and frontend entry points.

## 2. Creating a New File Explorer Plugin

### Step 1: Create the manifest

```json
{
  "id": "webdav-file-explorer",
  "name": "WebDAV File Explorer",
  "version": "1.0.0",
  "description": "WebDAV remote file system plugin",
  "category": "FILE_EXPLORER",
  "profileType": "WEBDAV_FILE_EXPLORER",
  "defaultPort": 443,
  "icon": "cloud",
  "enabled": true,
  "backend": "./backend/index.js",
  "ipc": {
    "send": ["session.open.fe.webdav", "session.close.fe.webdav"],
    "invoke": ["fe.list.webdav", "fe.read.webdav", "fe.write.webdav", "fe.delete.webdav", "fe.rename.webdav"],
    "on": []
  }
}
```

Key fields:
- `category`: Must be `FILE_EXPLORER` for file explorer plugins.
- `profileType`: Unique identifier (e.g. `SCP_FILE_EXPLORER`, `FTP_FILE_EXPLORER`, `SAMBA_FILE_EXPLORER`).
- `ipc.invoke`: For async handlers that return file listing, content, etc.
- `ipc.send`: For fire-and-forget handlers (like open/close session).

### Step 2: Implement the connector

Create `backend/webdav.connector.js`:

```javascript
const EventEmitter = require('events');

class WebDavFileExplorer extends EventEmitter {
  constructor(log, config) {
    super();
    this.log = log;
    this.config = config;
    this._client = null;
  }

  async connect() {
    const { url, username, password } = this.config;
    this.log.info(`Connecting to WebDAV at ${url}...`);
    // Establish your connection here
    this._client = await createWebDavClient({ url, username, password });
    this.emit('connected');
  }

  async listFiles(path) {
    // Return [{ name, type: 'file'|'dir', size, modifiedAt }, ...]
    return this._client.list(path);
  }

  async readFile(path) {
    return this._client.read(path); // returns Buffer
  }

  async writeFile(path, data) {
    await this._client.write(path, data);
  }

  async deleteFile(path) {
    await this._client.delete(path);
  }

  async renameFile(oldPath, newPath) {
    await this._client.rename(oldPath, newPath);
  }

  async disconnect() {
    if (this._client) {
      this._client.close();
      this._client = null;
    }
  }
}

module.exports = { WebDavFileExplorer };
```

### Step 3: Implement the backend entry

Create `backend/index.js`:

```javascript
const { WebDavFileExplorer } = require('./webdav.connector');

const sessions = new Map();

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry, runtimeAPI, expressApp } = context;

  // Re-publish the module-level factory through the runtime so
  // runtime.getConnector(profileId) can build WEBDAV_FILE_EXPLORER sessions (AI tools).
  const api = typeof runtimeAPI === 'function' ? runtimeAPI() : runtimeAPI;
  if (api && typeof api.registerConnector === 'function') {
    api.registerConnector('WEBDAV_FILE_EXPLORER', (log, config) => new WebDavFileExplorer(log, config));
  }

  // --- Express REST endpoints for file upload/download ---

  expressApp.post('/api/v1/webdav/:id', async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const { path, action, content } = req.body;
    try {
      if (action === 'list') {
        const files = await session.listFiles(path);
        res.json({ files });
      } else if (action === 'read') {
        const data = await session.readFile(path);
        res.json({ content: data.toString('base64') });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- IPC handlers for frontend ---

  ipcMain.handle('fe.list.webdav', async (event, { sessionId, path }) => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    return session.listFiles(path);
  });

  ipcMain.handle('fe.read.webdav', async (event, { sessionId, path }) => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    return (await session.readFile(path)).toString('base64');
  });

  ipcMain.on('session.open.fe.webdav', async (event, data) => {
    const explorer = new WebDavFileExplorer(logger, data.config);
    await explorer.connect();

    explorer.on('error', (err) => {
      event.sender.send('error', { category: 'webdav', error: err });
    });

    sessions.set(data.sessionId, explorer);

    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    if (registry) registry.register(data.sessionId, 'webdav', 'user', explorer);

    event.sender.send('session.connect.fe.webdav', { id: data.sessionId });
  });

  ipcMain.on('session.close.fe.webdav', (event, { sessionId }) => {
    const explorer = sessions.get(sessionId);
    if (explorer) explorer.disconnect();
    sessions.delete(sessionId);

    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    if (registry) registry.unregister(sessionId);
  });

  logger.info('[webdav-file-explorer] Plugin registered');
}

/** Capability: module-level, registered by host/plugins/loader.js. */
function createConnector(ctx) {
  return (log, config) => new WebDavFileExplorer(log, config);
}

module.exports = {
  id: 'webdav-file-explorer',
  profileTypes: ['WEBDAV_FILE_EXPLORER'],
  createConnector,   // shells/file explorers; use createDesktop for remote desktops
  createRoutes,
};
```

## 3. Express API for File Transfer

File explorer plugins use Express endpoints for streaming file uploads and downloads (via the `expressApp` provided in context). The Express server is shared — all plugins register their routes on the same app:

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/v1/<type>/:id` | POST | List, read, write, delete files |
| `/api/v1/<type>/upload/:id` | POST | Upload files with multipart |
| `/api/v1/<type>/download/:id` | POST | Download files with streaming |

See `plugins/scp-file-explorer/` or `plugins/ftp-file-explorer/` for working examples.

## 4. Context API

The `context` object passed to `createRoutes()` (and to `createConnector(ctx)`) provides:

| Property | Type | Description |
|---|---|---|
| `ipcMain` | Restricted wrapper (`handle`/`on`/`removeHandler`/`removeAllListeners`) | Register IPC handlers — **only for channels declared in the plugin manifest's `ipc` section**; anything else is rejected |
| `logger` | `Logger` | Electron-log instance |
| `platform` | object | Platform services (`keyring`, …) |
| `sessionRegistry` | `() => SessionRegistry` | Register/list/unregister sessions |
| `runtimeAPI` | Restricted wrapper object (not a getter) | `registerConnector(type, factory)` / `registerConfigResolver(type, resolver)` — only for the manifest's declared `profileType` |
| `expressApp` | `() => Express` | Shared Express app for REST endpoints |
| `projectRequire` | `Function` | `require()` restricted to Node builtins + manifest `dependencies` |
| `proxyService` | `() => {proxies: [...]}` | Proxy repository getter (config entries) |
| `secretService` | `() => {secrets, findSecretById, findSecretByName}` | Secrets filtered to the manifest's declared `secretTypes` |
| `settings` | `() => Settings` | App settings (lazy-loaded) |

## 5. Frontend Integration

File explorer plugins typically reuse the shared `FileExplorerComponent` for the UI. The frontend reads the plugin manifest and renders the shared file listing component automatically.

For a custom frontend, create an Angular component and register it in the bundled plugin's `frontend/*.plugin.ts`.

## 6. AI Tool Integration

Declaring `profileTypes: ['WEBDAV_FILE_EXPLORER']` + `createConnector(ctx)` makes the explorer resolvable through
`runtime.createConnector('WEBDAV_FILE_EXPLORER', log, config)` (and `RuntimeAPI.getConnector(profileId)` for
profile-based access), which is what `session_attach` and the file tools use. The MCP/ACP `scp_*` tools are protocol-specific and are
built from `back/src/runtime/tools/shared/scp.js`; the built-in AI file tools currently cover the bundled protocols only
(`scp_*`, `ftp_*`, `samba_*` in `back/src/runtime/tools/builtin-ai/files.js`) — a custom file protocol needs its own tool
definitions there; it is not picked up automatically.

## 7. Plugin Locations

- **Bundled**: `plugins/<id>/` — shipped with the app
- **External**: `~/.yaet/plugins/<id>/` — user-installed, disabled by default (must be explicitly enabled). Conflicts with bundled plugin IDs are skipped for security.

## 8. Examples

- `plugins/scp-file-explorer/` — SCP/SFTP with Express upload/download endpoints
- `plugins/ftp-file-explorer/` — FTP protocol with streaming
- `plugins/samba-file-explorer/` — SMB/CIFS Windows file sharing
