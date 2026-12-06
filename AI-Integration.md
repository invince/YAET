# YAET AI Integration Architecture

> How YAET exposes its capabilities to AI Agents via MCP, ACP, and built-in AI Chat.
> Last updated: 2026-12-06

---

## Architecture Overview

YAET layers **five concerns**, and the adapters split into two families that reach the OS by **different routes**:

- **Agent-facing** — `ai/`, `mcp/`, `acp/` go through the shared **Tool Layer** (schema, credential-blind contract, result envelope)
- **Human / ops-facing** — `ipc/` (the Electron UI plus the IPC handlers each plugin registers in `createRoutes`) and `cli/` (`doctor`, `hostkey`, `masterkey`, `cloud`, `upgrade`) call **`ops/` directly**, with no tool wrapper

That split is why the policy is applied by the **Execution Layer** on the agent routes only — the human routes are audited, not judged. See the note below.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ Interface Layer — back/src/adapter/                (5 adapters)          │
│                                                                          │
│  AGENT-FACING ─────────────────────────┐  HUMAN / OPS-FACING ──────────┐ │
│   ai/            mcp/          acp/    │   ipc/               cli/      │ │
│   Chat loop      stdio         stdio   │   Electron UI        doctor    │ │
│   36 tools       21 tools      21 tools│   + plugin routes    hostkey   │ │
│  via Execution Layer (policy+audit)    │   (createRoutes)     masterkey │ │
│  via Execution Layer (audit only)      │                      cloud     │ │
│                                        │                      upgrade   │ │
└──────────────────┼─────────────────────┴───────────┬────────────────────┘
                   ▼                                 ▼
┌──────────────────────────────────────────────────────────────────────────┐
│ Execution Layer — runtime/execution/   (docs/execution-lifecycle.md)     │
│   toolRunner (dispatch bridge) → agentExecution.run / humanExecution.run │
│   agent: ingress → decision → approval → result                          │
│   human: ingress ───────────────────────→ result   (audited, not judged) │
│   privilege refuses to run unaudited · deny stops after the decision     │
└──────────────────┬───────────────────────────────────────────────────────┘
                   ▼  (the lifecycle calls the tool / op)
┌────────────────────────────────────┐               │
│ Tool Layer — runtime/tools/        │               │
│   shared/      21 protocol tools   │               │
│   builtin-ai/  36 chat handlers    │               │
│   schema · credential-blind        │               │
│   no policy, no audit: the         │               │
│   lifecycle runs above this layer  │               │
└──────────────────┬─────────────────┘               │
                   ▼                                 ▼  direct call, no tools
┌──────────────────────────────────────────────────────────────────────────┐
│ Ops Layer — back/src/runtime/ops/                                        │
│   exec · files · sessions · profiles · config · security · cloud ·       │
│   knownHosts · tunnels        "No JSON Schema, no policy, no envelope."  │
└──────────────────────────────────┬───────────────────────────────────────┘
                                   ▼
┌──────────────────────────────────────────────────────────────────────────┐
│ Core · Services · Connectors · Platform                                  │
│   core/        runtimeAPI · pluginHost · sessionRegistry · approvalManager│
│   services/    config · secret · profile · knownHosts · proxy · socks ·   │
│                cloud · tunnel · envConfig                                │
│   connectors/  local + registry     audit/  auditLog (writers only)      │
│   exec/        toolResult · outputSpill · pathUtil       credentials/    │
│   session/     sessionAttach · sshPool     platform/  logger · paths     │
└──────────────────────────────────┬───────────────────────────────────────┘
                                   ▼
┌──────────────────────────────────────────────────────────────────────────┐
│ Plugins — plugins/*   (outside back/, a capability boundary)             │
│   terminal: ssh · telnet · winrm · serial · docker                       │
│   explorer: scp · sftp · ftp · samba · s3 · webdav                       │
│   desktop:  rdp · vnc                                                    │
│   createConnector(ctx) = capability · createRoutes(ctx) = IPC transport   │
└──────────────────────────────────────────────────────────────────────────┘
```

> **Two asymmetries the diagram is meant to expose.**
> 1. **Security:** the built-in AI Chat has an approval gate and (since #276) an audit trail; MCP and ACP are audited but still not approval-gated. #275/#276 landed the shared policy + audit; #277 closes the remaining approval gap.
>
>    **Entry points are not covered equally on purpose.** The agent paths (MCP / ACP / built-in AI) go through the policy, so each call writes `ingress → decision → result`. IPC and the CLI deliberately bypass the policy — a human clicking a menu item or running `known-hosts pin` is the principal, not a subject of the agent rules — but they are still audited: `runtime/execution/entries/ipc.js` wraps `ipcMain.handle` / `ipcMain.on` once at boot, and `runtime/execution/entries/cli.js` wraps every CLI subcommand, both writing `ingress → result` with `caller: ipc | plugin | cli`. Credential-bearing channels (`masterkey.*`, `crypto.*`, `secrets.*`, …) never record their arguments, and privilege channels refuse to run when the log cannot be written. Privilege classification is not duplicated per entry point: it comes from the single `TOOL_VERBS` / `ENTRY_VERBS` table in `runtime/policy/action.js`, so the agent, IPC, and CLI callers no longer each carry their own list. Skipping the policy is a decision; skipping the trail is not.
>    Full walkthrough (lifecycle, log format, fail-closed rules, how to add a step): **[docs/execution-lifecycle.md](docs/execution-lifecycle.md)**.
> 2. **Routing:** the agent lifecycle is applied at the **dispatch point** — `adapter/mcp/server.js` (`_handleToolCall`), `adapter/acp/server.js` (`tools/call`, `session/prompt`) and `adapter/ai/toolDefinitions.js` (`executeTool`) each call `runtime/execution/toolRunner.runTool()` — not by wrapping the tool collection, so a tool handler is plain and can only be reached from inside the lifecycle. IPC and CLI skip the Tool Layer entirely, so a decision point placed there governs the agent surface only. The CLI's commands mutate configuration and credentials (`masterkey`, `hostkey`, `cloud setup`), not remote hosts, and the IPC path is driven by the human — but neither is policy-gated today, and that must be stated rather than implied (see #275).

### Design Principles

1. **Runtime Layer has zero Electron dependency** — shared by all Adapters
2. **Plugin Layer makes all connectors interchangeable** — each connection type is an independent plugin
3. **Adapter is a thin protocol bridge** — one Adapter per protocol/interface
4. **Adapters are independent** — adding a new protocol means adding a new Adapter
5. **`runtimeAPI.getConnector(profileId, opts)`** is the unified factory; empty `profileId` returns a `LocalTerminalSession`
6. **Credentials never exposed to AI** — `listProfiles()` returns only `{id, name, type}` (P0-1: no host/port/login/password/secretId/proxyId; AI resolves credentials via profileId only)

---

## Layer Details

### 1. Runtime Layer (`back/src/runtime/`)

The core business logic, implemented as plain Node.js classes. **Zero Electron dependencies** — no `ipcMain`, no `BrowserWindow`, no `require('electron')`.

```
runtime/
├── core/            runtimeAPI.js · pluginHost.js · sessionRegistry.js · approvalManager.js
├── tools/           shared/ (21 protocol tools) · builtin-ai/ (36 chat handlers)
├── ops/             exec · files · sessions · profiles · config · security · cloud ·
│                    knownHosts · tunnels  (+ index.js)
├── execution/       the lifecycle: decision · audit · agent · human · result ·
│                    toolRunner (dispatch bridge) · entries/ (ipc, cli)
│                    — see docs/execution-lifecycle.md
├── audit/           auditLog.js (the writers; nobody else writes rows)
│                    IPC/CLI entry wrappers live in execution/entries/
├── exec/            toolResult.js · outputSpill.js · pathUtil.js (caps + spill-to-disk)
├── connectors/      local.js · registry.js
├── credentials/     credentialResolver · masterKey
├── session/         sessionAttach · sshPool
├── interfaces/      terminalRuntimeApi · fileExplorerRuntimeApi · remoteDesktopRuntimeApi
├── services/        configService · proxyService · cloudService · tunnelService · envConfig
├── platform/        logger · paths
└── boundary.spec.js ← the import-boundary contract (adapters ↔ plugins ↔ runtime)
```

**RuntimeAPI** is the central facade:

```
runtimeAPI
  ├── listProfiles(keyword?)          → {profiles: [{id, name, type}]} (name-only filter)
  ├── getConnector(profileId, opts?)  → connector instance
  │     ├── undefined/null            → LocalTerminalSession
  │     ├── SSH_TERMINAL              → SshTerminalSession (via plugin)
  │     ├── TELNET_TERMINAL           → TelnetSession (via plugin)
  │     ├── WIN_RM_TERMINAL           → WinRMSession (via plugin)
  │     ├── SCP_FILE_EXPLORER         → ScpFileExplorer (via plugin)
  │     ├── FTP_FILE_EXPLORER         → FtpFileExplorer (via plugin)
  │     ├── SAMBA_FILE_EXPLORER       → SambaFileExplorer (via plugin)
  │     ├── VNC_REMOTE_DESKTOP        → VncDesktop (via plugin)
  │     └── ...                       → any registered plugin connector
  ├── registerConnector(type, factory)  ← plugins call this at startup
  ├── resolveTunnel(tunnelId)           → resolved tunnel config
  └── _resolveRemoteConfig(profileId, opts) → resolved config (host, port, credentials)
```

### 2. Plugin Layer (`plugins/`)

All connection types are plugins. Each plugin provides:
- **Backend** (`backend/index.js`): exports `{ id, profileTypes, createConnector(ctx), createRoutes(context) }`
  - `createConnector(ctx) → (log, config) => session` — the **capability**: registered into `runtime/connectors/registry`, so MCP, ACP, CLI and the built-in AI get a session without touching this file
  - `createRoutes(context)` — the **transport**: registers the plugin's IPC handlers; only meaningful inside the Electron host (`context` carries `ipcMain`, `logger`, `runtimeAPI`, `terminalMap`)
  - `register(context)` is a legacy alias — the host accepts either, and warns once if a plugin exports **neither** (all of that plugin's channels then go unanswered)
- **Frontend**: profile form component (Angular or Web Component)
- **Manifest**: metadata (`ipc.send` / `ipc.invoke` / `ipc.on` channels, profile type, category, `enabled`)

**10 bundled plugins:**

| Plugin | Category | ProfileType | Connector |
|--------|----------|-------------|-----------|
| `ssh-terminal` | TERMINAL | SSH_TERMINAL | ssh2 Client |
| `telnet-terminal` | TERMINAL | TELNET_TERMINAL | telnet-client |
| `winrm-terminal` | TERMINAL | WIN_RM_TERMINAL | node-winrm |
| `serial-terminal` | TERMINAL | SERIAL_TERMINAL | serialport |
| `scp-file-explorer` | FILE_EXPLORER | SCP_FILE_EXPLORER | ssh2 SFTP |
| `sftp-file-explorer` | FILE_EXPLORER | SFTP_FILE_EXPLORER | ssh2 SFTP |
| `ftp-file-explorer` | FILE_EXPLORER | FTP_FILE_EXPLORER | basic-ftp |
| `samba-file-explorer` | FILE_EXPLORER | SAMBA_FILE_EXPLORER | v9u-smb2 |
| `vnc-remote-desktop` | REMOTE_DESKTOP | VNC_REMOTE_DESKTOP | WebSocket proxy |
| `rdp-remote-desktop` | REMOTE_DESKTOP | RDP_REMOTE_DESKTOP | `rdp.proxy.js` TCP/TLS→WS bridge + `ironrdp-wasm` client in the renderer |

**3 external plugin examples:**

| Plugin | Category | ProfileType |
|--------|----------|-------------|
| `s3-file-explorer` | FILE_EXPLORER | S3_FILE_EXPLORER |
| `spice-remote-desktop` | REMOTE_DESKTOP | SPICE_REMOTE_DESKTOP |
| `webdav-file-explorer` | FILE_EXPLORER | WEBDAV_FILE_EXPLORER |

Plugins are wired in two separate halves — capability and transport:

```javascript
// plugins/<id>/backend/index.js
module.exports = {
  id: 'ssh-terminal',
  profileTypes: ['SSH_TERMINAL'],

  // Capability: the host registers this into runtime/connectors/registry.
  // Used by MCP, ACP, CLI and the built-in AI — no Electron needed.
  createConnector(ctx) {
    const opts = sessionOpts(ctx);                  // injected knownHosts / proxy services
    return (log, config) => new SshTerminalSession(log, config, opts);
  },

  // Transport: IPC handlers, only inside the Electron host.
  createRoutes(context) {
    const { ipcMain, logger } = context;
    const api = resolveMaybe(context.runtimeAPI);
    api.registerConnector('SSH_TERMINAL', createConnector(context));  // scoped to profileTypes
    ipcMain.on('session.open.terminal.ssh', /* ... */);
  },
};
```

`ctx` injection is not optional: a plugin that cannot obtain `knownHostsService` or `proxyTunnel` from `ctx` must **throw**, not silently skip host-key verification or proxy routing.

### 3. Services Layer (`back/src/runtime/services/`)

Infrastructure services — these are NOT protocol-specific:

| Service | File | Purpose |
|---------|------|---------|
| `ConfigService` | `configService.js` | JSON config read/write (profiles, settings, secrets, cloud, proxies) |
| `SecretService` | `secretService.js` | Secret CAS + AES encryption/decryption via the master key (keytar lives in `credentials/masterKey.js`) |
| `PluginHost` | `../core/pluginHost.js` | Plugin discovery, loading, route/handler registration, merged manifest (not a service) |
| `ProfileService` | `profileService.js` | SSH config resolution by profile name/ID |
| `ProxyService` | `proxyService.js` | HTTP CONNECT / SOCKS4/5 proxy tunneling |
| `CloudService` | `cloudService.js` | Git-based cloud sync |
| `EnvConfig` | `envConfig.js` | Environment variable / config resolution |
| `KnownHostsService` | `knownHostsService.js` | SSH known_hosts management |
| `TunnelService` | `tunnelService.js` | SSH tunnel lifecycle management |
| `TunnelRules` | `tunnelRules.js` | Tunnel port-forwarding rules |
| `SocksServer` | `socksServer.js` | Local SOCKS5 proxy server |

### 4. Interface Layer (Adapters)

#### 4a. Electron IPC Adapter (`back/src/adapter/ipc/`)

Handlers that bridge the Electron UI to the runtime. They call **`runtime/ops/*` directly** (`ops/sessions`, `ops/security`, `ops/exec`) — there is no tool wrapper and therefore no schema/envelope/policy in this path. They are **audited**: `runtime/execution/entries/ipc.js` wraps `ipcMain.handle`/`ipcMain.on` once at boot and routes every channel through `humanExecution.run` (`ingress → result`, `caller: ipc | plugin`). Plugin IPC channels arrive the same way: each plugin's `createRoutes()` registers `ipcMain` handlers that call `api.createConnector()` / the session APIs itself.

```
adapter/ipc/
├── backend.js                 ← Express API server (port 13012)
├── configFiles.js             ← IPC: settings/profiles/secrets save/reload
├── security.js                ← IPC: master key, encryption/decryption
├── cloud.js                   ← IPC: cloud upload/download
├── clipboard.js               ← IPC: clipboard operations
├── customSession.js           ← IPC: custom command sessions
├── localFile.js               ← IPC: local file operations
├── pluginHandler.js           ← IPC: plugin list, manifest, frontend reading
├── knownHosts.js              ← IPC: SSH known_hosts approve/reject
├── settingBackup.js           ← IPC: settings backup/restore
├── tunnels.js                 ← IPC: SSH tunnel start/stop
├── commonIpc.js               ← IPC: common utilities
├── autoUpdater.js             ← IPC: auto-update
├── rateLimiter.js             ← API rate limiting
├── terminal/
│   ├── terminalHandler.js     ← IPC: terminal input/resize routing
│   └── localHandler.js        ← IPC: local terminal open/close
└── ai/
    ├── aiChat.js              ← IPC: AI chat, tool execution
    └── acpClient.js           ← IPC: ACP client
```

#### 4b. AI Adapter (`back/src/adapter/ai/`)

```
adapter/ai/
├── aiClient.js                ← OpenAI-compatible HTTP client
├── toolDefinitions.js         ← 36 tool definitions + executeTool dispatcher
└── functionLoop.js            ← Recursive function calling loop (max 10 depth)
```

#### 4c. Protocol Servers (`back/src/adapter/`)

Standalone servers — can run without Electron:

```
back/src/adapter/
├── cli.js                     ← Unified CLI entry point
├── common/
│   ├── credentialResolver.js  ← Decrypt YAET profiles/secrets from ~/.yaet/
│   ├── execDetached.js        ← MCP detached exec tools (exec_detach/exec_read/exec_kill)
│   ├── logger.js              ← Standalone logger (no Electron)
│   └── masterKey.js           ← Master key derivation/shared logic
├── mcp/
│   ├── server.js              ← MCP Server (JSON-RPC 2.0, stdio)
│   ├── setup.js               ← Shared MCP tool registration (exec, SCP, known hosts, PTY sessions)
│   ├── index.js               ← MCP bootstrap + runtime wiring
│   └── tools/
│       ├── ssh.js             ← SSH tools (execute, sudo_execute, profiles)
│       ├── scp.js             ← Shared MCP/ACP SCP tools (file ops + stat/rename/mkdir/chmod)
│       ├── knownHosts.js      ← host-key list/probe/pin
│       └── local.js           ← Local tool (execute)
└── acp/
    ├── server.js              ← ACP Server
    └── index.js               ← ACP entry
```

---

## AI Tool Surfaces

The Electron built-in AI Chat exposes 36 tools. The standalone protocol servers expose a different surface: MCP and ACP both expose the same 21 tools, built from the same factories (`back/src/adapter/acp/tools.js`), so they cannot drift apart.

### Built-in AI Chat Tools (36)

| Category | Tools |
|----------|-------|
| **Profile** | `profile_list` |
| **Terminal** | `local_execute` |
| **SCP** | `scp_list_files`, `scp_read_file`, `scp_write_file`, `scp_delete_files`, `scp_rename_file`, `scp_copy_files`, `scp_move_files`, `scp_create_folder`, `scp_search_files`, `scp_download_file` |
| **FTP** | `ftp_list_files`, `ftp_read_file`, `ftp_write_file`, `ftp_delete_files`, `ftp_rename_file`, `ftp_copy_files`, `ftp_move_files`, `ftp_create_folder`, `ftp_search_files`, `ftp_download_file` |
| **Samba** | `samba_list_files`, `samba_read_file`, `samba_write_file`, `samba_delete_files`, `samba_rename_file`, `samba_copy_files`, `samba_move_files`, `samba_create_folder`, `samba_search_files`, `samba_download_file` |
| **Session** | `session_list`, `session_read`, `terminal_open`, `session_write` |

Tools for the same operation across protocols (scp/ftp/samba) share a single implementation via switch fall-through.

### MCP Server Tools (21)

| Tool | Parameters | Description |
|------|------------|-------------|
| `ssh_execute` | `profileId` / `profileName` or `host`, `username`, `password`; `command`; optional `timeoutSeconds` | Execute a command on the selected SSH profile; returns `{ok, exitCode, stdout, stderr, truncated, totalBytes, hint}` |
| `ssh_sudo_execute` | Same selectors as `ssh_execute`; `command`; optional `timeoutSeconds` | Execute a sudo command and return the structured exec envelope; reuses the profile password and falls back to passwordless `sudo -n` when needed |
| `yaet_profiles` | None | List YAET profiles as `{id, name, type}` only; no credentials are exposed |
| `scp_list_files` | Profile selector or manual credentials; optional `path`, `limit`, `offset`, `sort` | List a remote directory; defaults to `/`, supports paging and `name`/`size`/`mtime` sorting, and returns `{ok, path, files, total, offset, limit, truncated}` |
| `scp_read_file` | Profile selector or manual credentials; absolute `path`; optional `offset`, `limit`, `maxBytes` | Read a remote file with byte-range paging and binary detection; returns `{path, offset, bytesRead, totalBytes, truncated, binary, content?, hint?}` |
| `scp_write_file` | Profile selector or manual credentials; absolute `path`, `content`; optional `overwrite` | Write UTF-8 content to a remote file; existing files fail with `FILE_EXISTS` unless `overwrite:true` is supplied |
| `scp_delete_file` | Profile selector or manual credentials; full absolute `path`, or legacy parent `path` + `name` | Delete a remote file and return `{ok:true, deleted:{path,parent,name}}` |
| `scp_stat` | Profile selector or manual credentials; absolute `path` | Read remote file or directory metadata |
| `scp_rename` | Profile selector or manual credentials; `source`; `target` or `newName` | Rename or move a remote file or directory; `target` takes precedence over `newName` |
| `scp_mkdir` | Profile selector or manual credentials; `path`; optional `recursive` | Create a remote directory; recursive by default and idempotent when the directory already exists |
| `scp_chmod` | Profile selector or manual credentials; `path`, `mode` | Set permissions from a safe octal-mode whitelist; `644` or `0755` are accepted and broad modes such as `777` are rejected |
| `local_execute` | `command`; optional `cwd`, `timeoutSeconds` | Execute a foreground local shell command; returns the structured exec envelope |
| `exec_detach` | `command`; optional `cwd`, `env` | Start a local background process and return its tracked pid |
| `exec_read` | `pid`; optional `stream`, `offset`, `limitBytes` | Read stdout or stderr captured for a pid returned by `exec_detach`; supports byte offsets and size limits |
| `exec_kill` | `pid`; optional `timeoutSeconds` | Terminate a local pid spawned by the same MCP server; refuses arbitrary pids |
| `session_attach` | optional `target`, SSH `profileId`/`profileName` or manual SSH fields, local `cwd`/`terminalExec`, optional `command`, `initCmd`, `rows`, `cols`, `waitSeconds`, `idleMs` | Open a stateful SSH or local PTY, return a tracked `sessionId`, and return the first captured PTY output; SSH selector uses the same profile resolution rules as `ssh_execute` |
| `session_send` | `sessionId`, `input`; optional `raw`, `waitSeconds`, `idleMs` | Write input to an open PTY session, wait for output to settle, and return the captured stdout delta since the previous send/read |
| `session_read` | `sessionId`; optional `offset`, `limitBytes`, `waitSeconds`, `idleMs` | Read PTY output from the stored byte offset or an explicit offset; defaults to output since the previous read/send |
| `session_close` | `sessionId` | Close the PTY, return any final captured delta, and remove the session from the in-memory registry |
| `session_list` | None | List PTY sessions currently tracked by the current MCP/ACP process, including closed sessions not yet pruned |
| `yaet_known_hosts` | `action: "list" | "probe" | "pin"`; probe requires `host`; pin also requires exact `fingerprint` | List, probe, or pin OpenSSH host keys; `pin` refuses writes when the presented SHA256 fingerprint does not match exactly |

MCP SSH and SCP tools accept `profileId` from `yaet_profiles`; `profileName` is a convenience alias. `profileId` is resolved first, `profileName` matches exact names then unique prefixes, and ambiguous prefixes fail with candidate list. When either profile selector is supplied, manual `host`, `username`, and `password` are ignored.

When resolving manual credentials (no profile selector), a plaintext `password` is rejected with `PLAINTEXT_PASSWORD_FORBIDDEN` by default; set `YAET_MCP_ALLOW_PLAINTEXT=1` to override. The error message points the caller to `profileName`.

Exec-style tools do **not** turn nonzero exit codes into JSON-RPC `isError`. `isError` is true only when tool execution fails or the structured result has `ok:false`.

`ssh_sudo_execute` runs `sudo -n` when no profile password is stored, so NOPASSWD sudo works; if sudo requires a password, it returns `ok:false` with `code:"SUDO_PASSWORD_MISSING"`.

MCP and ACP reuse one authenticated SSH connection per profile for a short idle window (default 60s, `YAET_MCP_SSH_POOL_TTL_MS`; max 100 uses, `YAET_MCP_SSH_POOL_MAX_REUSES`; disable with `YAET_MCP_SSH_POOL=0`). A failed pooled command retries once on a fresh connection; host-key and sudo-password failures do not retry.

Detached exec tools are available on both MCP and ACP. `exec_detach` starts a local shell process and returns only a tracked pid. `exec_read` supports `stdout`/`stderr`, byte `offset`, and `limitBytes`, while `exec_kill` accepts only pids spawned by the same MCP server; it does not terminate arbitrary OS pids. The registry is in-memory with a default retention window of 60 minutes and a maximum of 200 tracked jobs.


PTY session tools are available to both MCP and ACP. `session_attach` opens a YAET SSH or local terminal session and returns a process-local `sessionId`; `session_send` and `session_read` advance a byte-offset cursor and return only newly captured PTY output, while `session_close` releases the session and `session_list` shows the sessions still tracked by the current server process. SSH attach uses the same credential/profile rules as `ssh_execute`; manual plaintext passwords obey `YAET_MCP_ALLOW_PLAINTEXT`. The session registry is in-memory, caps the current process at 50 tracked sessions, prunes closed sessions after 60 minutes, and stores each session's retained output buffer under `YAET_MCP_SESSION_MAX_BUFFER_BYTES` (default 1 MiB).

### ACP Server Tools (21)

ACP exposes the **same 21 tools as MCP**, built from the same factory (`createSharedTools()` in `back/src/runtime/tools/shared`) via `back/src/adapter/acp/tools.js`: `ssh_execute`, `ssh_sudo_execute`, `yaet_profiles`, the 8 `scp_*` tools, `local_execute`, the 3 `exec_*` detached-exec tools, `yaet_known_hosts`, and the 5 session tools. A parity test asserts identical names, `inputSchema` and descriptions, so the two servers cannot drift apart again — an ACP-driven agent can move files, discover profiles and use detached exec exactly like an MCP one.

Exec-style tools use the same structured result envelope, `timeoutSeconds` and output caps as MCP, and accept `profileId` (preferred) or `profileName` (alias). PTY sessions use process-local `sessionId` values; ACP protocol session management remains separate from that tool family and includes `session/new`, `session/prompt` and `session/close`.

---

## AI Chat Function Calling Flow

```mermaid
sequenceDiagram
    participant User as User
    participant Angular as Angular Chat UI
    participant IPC as IPC (electronMain)
    participant AILoop as Function Call Loop
    participant OpenAI as OpenAI API
    participant TE as ToolExecutor
    participant Plugin as Plugin Connector

    User->>Angular: Type message & send
    Angular->>IPC: invoke('ai.send-with-tools', {messages})
    IPC->>AILoop: _functionCallLoop()
    AILoop->>OpenAI: POST /chat/completions (messages + tools[])
    OpenAI-->>AILoop: tool_calls: profile_list({})
    AILoop->>TE: execute('profile_list', {})
    TE->>TE: decrypt profiles.json
    TE-->>AILoop: {profiles: [{id, name, type}]}
    AILoop->>OpenAI: POST /chat/completions (messages + tool result)
    OpenAI-->>AILoop: tool_calls: ssh_execute({profileId, command})
    AILoop->>TE: execute('ssh_execute', ...)
    TE->>TE: resolve profile + secret via RuntimeAPI
    TE->>Plugin: connector.exec(command)
    Plugin-->>TE: {stdout, stderr, exitCode}
    TE-->>AILoop: command result
    AILoop->>OpenAI: POST /chat/completions (messages + tool result)
    OpenAI-->>AILoop: final text response
    AILoop-->>IPC: response.choices[0].message
    IPC-->>Angular: resolved Promise
    Angular->>User: Display AI response
```

---

## Security Model

**Only IDs cross the process boundary — never plaintext credentials.**

```
   ┌─ Angular (Renderer) ──────────────────────────┐
   │  messages: ["check disk on web-server"]       │
   │  AI sees: profile_list → [{id:"abc",          │  ← only id, no host/login/password
   │                           name:"web-server"}] │
   │  AI calls: ssh_execute({profileId:"abc",      │  ← only profileId
   │                          command:"df -h"})    │
   └───────────────────────────────────────────────┘
                         │ IPC (secure channel)
                         ▼
   ┌─ Electron Main Process ───────────────────────┐
   │  ToolExecutor:                                 │
   │    1. reads ~/.yaet/profiles.json              │  ← encrypted storage
   │    2. decrypts with master key (keytar)        │  ← OS keychain (main process only)
   │    3. finds profile by ID                      │
   │    4. resolves secretId → secrets.json         │  ← encrypted storage
   │    5. decrypts secret → login/password/key     │
   │    6. RuntimeAPI.getConnector() → plugin       │
   │    7. connector.exec(command)                  │  ← credentials only in main process memory
   │    8. returns {stdout, stderr} only            │  ← no credential leakage
   └───────────────────────────────────────────────┘
```

Key guarantees:

- **AI never sees plaintext credentials** — it only knows `profileId`, not host/port/username/password/privateKey
- **Angular renderer can't see them either** — `profile_list` returns only `{id, name, type}`, no host/port/login/password/secretId/proxyId
- **Master key never leaves renderer** — `masterkey.get` replaced by `masterkey.exists` (boolean only) + `masterkey.match` (main process timing-safe comparison) + `crypto.encrypt/decrypt` (main process encryption). Renderer has zero access to the master key or CryptoJS.
- **Credentials exist only in main process memory** — ToolExecutor decrypts, uses, and discards; never persisted, serialized, or sent back to renderer
- **Encrypted storage** — `profiles.json` and `secrets.json` use AES encryption + master key (OS keychain via keytar)
- **AI can't access directly** — even with a malicious prompt, AI can only call 36 tools with limited parameters; it can't enumerate secretId or read files directly
- **AI privilege escalation blocked** — `executeTool` ignores AI-passed `secretId`/`proxyId`, uses only profile-bound credentials; 36 tool schemas enforce this at the schema level
- **AI command approval** — dangerous commands and destructive file operations require user approval; regex rules pre-compiled with ReDoS protection. Scope: the **built-in Chat path only** (`adapter/ai/toolDefinitions.js` → `approvalManager`). MCP/ACP calls are not approval-gated today; they are audited instead (see #275/#276/#277 for the unified policy + approval queue)
- **AI download sandbox** — `localPath` restricted to configurable download directory; base64 inline capped at 512KB
- **Proxy support** — SSH/SCP connections can route through configured proxies

---

## Running the Servers

```bash
# MCP Server (for Claude Desktop, Hermes, etc.)
npm run mcp

# ACP Server (for ACP-compatible agents)
npm run acp

# Via the Electron binary (all source stays inside asar) — both protocols
/opt/YetAnotherElectronTerm/yet-another-electron-term --mcp --no-sandbox --ozone-platform=headless
/opt/YetAnotherElectronTerm/yet-another-electron-term --acp --no-sandbox --ozone-platform=headless
```

`--mcp` and `--acp` are symmetric packaged entry points: both are intercepted in
`back/src/host/electron/electronMain.js` before any Electron/GUI require, both ship
`back/src/adapter/` inside the asar, and both re-exec as pure Node on Windows (a
GUI-subsystem `.exe` never receives stdin). Without `--acp` the packaged binary
falls through to the GUI, which dies with `Missing X server or $DISPLAY` in a
headless shell — that is the tell that you are running a build that predates it.

## Claude Desktop Configuration

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "yaet": {
      "command": "node",
      "args": ["/path/to/yaet/back/src/adapter/cli/index.js", "mcp"]
    }
  }
}
```

After configuration, Claude can directly execute commands on your servers:
- "SSH into my production server and check disk usage"
- "List the files in /var/log on the web server"
- "Read the nginx config file from the remote server"

---

## File Structure Summary

| Layer | Directory | Key Files |
|-------|-----------|-----------|
| **Adapters** | `back/src/adapter/` | `ipc/backend.js` · `ai/{aiClient,toolDefinitions,functionLoop}.js` · `mcp/server.js` · `acp/{server,tools}.js` · `cli/index.js` |
| **Tools** | `back/src/runtime/tools/` | `shared/` (21 protocol tools) · `builtin-ai/` (36 chat handlers) |
| **Ops** | `back/src/runtime/ops/` | `exec`, `files`, `sessions`, `profiles`, `config`, `security`, `cloud`, `knownHosts`, `tunnels` |
| **Execution** | `back/src/runtime/execution/` | `agent.js`, `human.js`, `decision.js`, `audit.js`, `result.js`, `context.js`, `toolRunner.js` — the policy/approval/audit lifecycle |
| **Core** | `back/src/runtime/core/` | `runtimeAPI.js`, `pluginHost.js`, `sessionRegistry.js`, `approvalManager.js` |
| **Audit** | `back/src/runtime/audit/` | `auditLog.js` — the writers (ingress/decision/result). Entry coverage for IPC/CLI lives in `runtime/execution/entries/` |
| **Credentials** | `back/src/runtime/credentials/` | `credentialResolver.js`, `masterKey.js`, `sshHandshake.js` |
| **Services** | `back/src/runtime/services/` | `configService`, `secretService`, `profileService`, `knownHostsService`, `proxyService`, `socksServer`, `cloudService`, `tunnelService`, `envConfig` |
| **Plugins** | `plugins/` | 10 bundled plugins, each with `backend/`, `frontend/` and `manifest.json` |