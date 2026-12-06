# Yet Another Electron Terminal (YAET)

English | [Chinese](./README.cn.md)

## Description

YAET is a comprehensive remote connection and management tool built with Angular and Electron. It provides a unified interface for managing remote servers, executing commands, transferring files, and accessing remote desktops — all from a single application.

## Quick Install

One command downloads the latest release and installs the app plus the `yaet` headless CLI shim.

**Linux** — installs the AppImage, a desktop entry, and `yaet`:

```bash
curl -sSL https://raw.githubusercontent.com/invince/YAET/master/install.sh | bash
```

**macOS** — installs the `.app` to `/Applications` (or `~/Applications`) and `yaet`:

```bash
curl -sSL https://raw.githubusercontent.com/invince/YAET/master/install-macos.sh | bash
```

**Windows** — runs the NSIS installer silently and puts `yaet.cmd` on your user PATH (PowerShell):

```powershell
irm https://raw.githubusercontent.com/invince/YAET/master/install.ps1 | iex
```

Prebuilt installer packages (`.exe`, `.AppImage`, `.deb`, `.dmg`/`.zip`) are published at https://github.com/invince/YAET-RELEASE.

On servers without a display, prefer the `.deb` release (AppImage needs FUSE) and follow [docs/headless-cli.md](docs/headless-cli.md) for the headless bootstrap (`doctor --fix-shim` → `masterkey set` → `cloud setup` → `cloud download`).

## Key Features

### 🖥️ Terminal Connections
- **SSH**: Secure shell connections with key-based and password authentication
- **SSH port forwarding**: local / remote / dynamic (SOCKS5) tunnels created and managed in the sidebar tunnel manager (status, traffic, uptime, one-click start/stop, auto-reconnect); each tunnel binds to an existing SSH profile or an adhoc host with credentials; independently encrypted storage with optional cloud sync
- **Telnet**: Legacy telnet protocol support
- **WinRM**: Windows Remote Management for PowerShell sessions
- **Serial**: Serial port terminal for connecting to hardware devices (routers, switches, embedded boards, etc.) with configurable baud rate, data bits, stop bits, parity, and flow control
- **Local Terminal**: Integrated local shell access (CMD, PowerShell, PowerShell 7, Bash)
- <img width="3552" height="2094" alt="image" src="https://github.com/user-attachments/assets/6a55a46b-0dfe-46cd-bcf8-16967a791a5e" />
- <img width="3530" height="2190" alt="image" src="https://github.com/user-attachments/assets/da9e3f0b-5b67-412d-b179-556899d9e120" />
- serial example: <img width="2871" height="1920" alt="image" src="https://github.com/user-attachments/assets/6ad9f9b7-854e-4cef-a780-73e5981bca03" />

### 📁 Remote File Explorer
- **SCP/SFTP**: Secure file transfer over SSH
- **FTP**: Standard FTP protocol support
- **SMB/SAMBA**: Windows file sharing protocol
- **WebDav**:  External Plugin Example.  Web-based Distributed Authoring and Versioning.
- **S3**: Amazon Simple Storage Service (S3) is a service offered by Amazon Web Services (AWS) that provides object storage through a web service interface
- s3 example: <img width="3330" height="969" alt="image" src="https://github.com/user-attachments/assets/aa4d5122-9230-47e3-850e-4c15ed3a62e7" />


### 🖼️ Remote Desktop
- **VNC**: Virtual Network Computing for remote desktop access
- **RDP**: Remote Desktop Protocol (Windows)
- **SPICE**: External Plugin Example. The Simple Protocol for Independent Computing Environments — a remote-display system built for virtual environments

- vnc example <img width="3540" height="2177" alt="image" src="https://github.com/user-attachments/assets/6d73f239-5061-42d9-bc66-d4ed000843a7" />
- spice example <img width="3300" height="1677" alt="image" src="https://github.com/user-attachments/assets/749d8391-921c-4f6f-8369-0607774477c7" />


### ⚡ Custom Commands
- Create your own custom commands/connections
- <img width="2809" height="2035" alt="image" src="https://github.com/user-attachments/assets/0269e8f0-5f74-4bff-a590-0d6172f93e17" />


### 🔐 Secrets Management
- Secure password storage using system keychain to encrypt
- SSH key management with passphrase support
- Reusable credentials across multiple profiles
- Support for login/password and SSH key authentication
- Master-key change re-encrypts every encrypted file atomically in the main process (never from renderer memory)
- Keep a backup of `~/.yaet/`: if the keyring key no longer matches the files, decryption fails with `Malformed UTF-8 data` / `No master key defined` — restore the files, then put the matching-era master key back into the keyring (delete + first-time setup); never save or Force Continue while the key mismatches, or empty data will overwrite the good files
- <img width="2879" height="1653" alt="image" src="https://github.com/user-attachments/assets/3ea5f344-2c70-4eb9-a310-bca7f8451cd1" />


### ☁️ Cloud Sync
- Synchronize profiles and settings (all encrypted via system keychain) across devices via your own git repository (could be GitHub, GitLab, or even your own git server). We don't provide cloud sync service. All is up to you.
- Seamless multi-device workflow
- <img width="2366" height="2058" alt="image" src="https://github.com/user-attachments/assets/48432c20-cabc-44e5-86ac-83c30c7bca71" />


### 🎨 Additional Features
- Tabbed interface for multiple concurrent connections
- Split-screen view (vertical & horizontal) for side-by-side sessions
- Connection profiles with custom groups and tags
- In-terminal search (Ctrl+Shift+F): regex/whole-word/case-sensitive matches with highlight and match counter
- Command palette (Ctrl+K): fuzzy search to connect profiles, switch tabs, trigger common actions
- Session reconnection after network interruptions
- Customizable themes and color schemes
- Flat and tree view modes for profile navigation

### 🌐 Proxy Management
- **HTTP / SOCKS4 / SOCKS5**: Configure proxy servers for connections that need to go through a proxy
- **Authenticated Proxies**: Reuse credentials from Secrets Management for proxy authentication
- **Per-Profile Assignment**: Assign a specific proxy to each connection profile

### 🤖 AI Assistant
- **Two Provider Modes**:
  - **Web Mode**: Connect to any OpenAI-compatible API (OpenAI, local LLM, etc.) with a URL and API key
- **Agent Mode**: Enable the AI to execute commands directly in your terminal for autonomous problem solving
- **Built-in AI Chat (36 tools)**: profile management, local execution, SCP/FTP/Samba file operations, PTY sessions
- **Context Awareness**: Ask questions about your active terminal output or specific session context
- **Command Approval**: Dangerous commands require user approval before execution
- **Execution Policy + Audit Trail**: every agent call is checked against a verb/effect policy and recorded as `ingress → decision → result`; human actions (UI, CLI) are recorded too. See [docs/execution-lifecycle.md](docs/execution-lifecycle.md)
- **Persistent Chat History**: Manage multiple chat sessions with persistent storage, renaming, and history tracking
- **Draggable Chat Panel**: Resizable, repositionable floating chat window

### 🔌 MCP / ACP Protocol Servers

**MCP Server (Model Context Protocol)**:
- **From source**: run `npm run mcp` (i.e. `node back/src/adapter/cli/index.js mcp`) to start an MCP server via stdio transport
- **Packaged app**: the installed binary handles it directly — no wrapper script needed (source stays inside asar): `~/.local/bin/YetAnotherElectronTerm.AppImage --mcp`
- **Headless flags**: when launched by an agent (no display), add Electron flags: `--mcp --no-sandbox --ozone-platform=headless`
- **Master key**: headless environments have no OS keyring, so export `YAET_MASTER_KEY` (or `YAET_MASTER_KEY_FILE` pointing to a 0600 file) before starting — otherwise profile decryption fails
- **Tools (21)**: `ssh_execute`, `ssh_sudo_execute`, `yaet_profiles`, `scp_list_files`, `scp_read_file`, `scp_write_file`, `scp_delete_file`, `scp_stat`, `scp_rename`, `scp_mkdir`, `scp_chmod`, `local_execute`, `exec_detach`, `exec_read`, `exec_kill`, `yaet_known_hosts`, `session_attach`, `session_send`, `session_read`, `session_close`, `session_list`
- **Remote file metadata**: `scp_stat`, `scp_rename`, `scp_mkdir`, and `scp_chmod` operate on absolute remote paths through the same profile resolver; `scp_rename` refuses existing destinations by default, and `scp_chmod` accepts the safe octal modes `400`, `444`, `500`, `550`, `555`, `600`, `640`, `644`, `660`, `664`, `700`, `750`, `755`, `770`, `775`.
- **Bounded output**: every exec tool caps each stream at 64 KiB (`YAET_MCP_MAX_OUTPUT_BYTES`) inside the execution path — not after buffering — and a big-but-successful command is data (`ok:true`, `truncated:true`, real `totalBytes`), never an error. `capture:"disk"` on `ssh_execute`/`ssh_sudo_execute`/`local_execute` spills the FULL output to `/tmp/yaet-mcp-output-*` and returns an `outputId` you page with `exec_read({ outputId, offset, limitBytes })`; quotas: 256 MiB per output, 1 GiB shared, 20 entries, 60 min retention.
- **Detached exec**: `exec_detach` starts a background command and returns a tracked pid; `exec_read` reads stdout or stderr by byte offset, and `exec_kill` can terminate only pids spawned by the same MCP server.
- **PTY sessions**: `session_attach` opens an SSH or local PTY and returns a tracked `sessionId`; `session_send` and `session_read` return only output captured since the previous call, `session_list` shows tracked sessions, and `session_close` releases one. Sessions are in-memory, capped at 50 tracked sessions, with each session's retained output buffer defaulting to 1 MiB (`YAET_MCP_SESSION_MAX_BUFFER_BYTES` overrides).
- **Connection reuse**: MCP/ACP keep one authenticated SSH connection per profile for a short idle window (60s TTL, 100 uses; `YAET_MCP_SSH_POOL_TTL_MS` / `YAET_MCP_SSH_POOL_MAX_REUSES`, disable with `YAET_MCP_SSH_POOL=0`); a failed command retries once on a fresh connection
- **Headless host keys**: `yaet_known_hosts` exposes `list`/`probe`/`pin`; `probe` returns the presented `SHA256`, and `pin` stores it only when the supplied fingerprint matches exactly (fail-closed)
- **Exec result envelope**: `ssh_execute`, `ssh_sudo_execute`, and `local_execute` return `{ok, exitCode, stdout, stderr, truncated, totalBytes, hint}`; a nonzero exit code is command data, not a protocol error, and stdout/stderr are capped at 64 KiB per stream by default (`YAET_MCP_MAX_OUTPUT_BYTES` overrides)
- **Remote file paging**: `scp_list_files` defaults to `/` and supports `limit`/`offset`/`sort`; `scp_read_file` supports byte `offset`/`limit`/`maxBytes`, reports `truncated` plus a next-page `hint`, and flags NUL-bearing files as `binary`
- **MCP SCP file contract**: `scp_write_file` writes UTF-8 content to an absolute remote path only after its parent directory exists, and it fails atomically with `FILE_EXISTS` unless `overwrite:true` is passed for an existing target; `scp_delete_file` deletes file paths and returns the normalized `deleted` object
- **Credential resolution**: MCP/ACP remote SSH operations require `profileId` (preferred, from `yaet_profiles`) or `profileName`. YAET resolves the credentials internally.
- **Zero-credential prompts**: an agent can be given full SSH/SCP/SFTP reach and still never receive an address, a login or a password — see [Credentials never enter the agent's context](#-credentials-never-enter-the-agents-context-profileid)
- **Tested with**: Hermes agent ✅

#### 🔐 Credentials never enter the agent's context (`profileId`)

Every `ssh_*` / `scp_*` tool takes a `profileId` in place of `host` + `username` + `password`, while `profileName` remains a convenience alias. The MCP server decrypts `~/.yaet/profiles.json` / `secrets.json` with the master key **inside the YAET process**, resolves the profile, and passes the raw connection config straight to the SSH/SFTP connector. The agent sees neither the address, the login, nor the password — it only ever names a profile id/alias, and those are the only profile identities `yaet_profiles` will hand out.

Setup is one-time and happens outside the agent: add each host once as an SSH profile in the YAET app (those profiles are exactly what `yaet_profiles` lists). No prompt, script or config ever needs to know the credential.

**1. Discover — ids, names and types only.** `yaet_profiles` is deliberately lossy: `id` + `name` + `type`, never host, port, login, auth details or secret.

```jsonc
// tools/call → yaet_profiles
[
  { "id": "ubnp049d86", "name": "DGX", "type": "SSH_TERMINAL" },
  { "id": "e07841fa-95dd-4cb1-b2de-1843d631fff3", "name": "0 PVE Nuc", "type": "SSH_TERMINAL" },
  { "id": "2gfpr9pxe8l", "name": "00_k3s", "type": "SSH_TERMINAL" }
]
```

**2. Execute — one argument.** Same `hostname` command, two ways:

```jsonc
// ❌ the whole credential lives in the transcript from now on
{ "name": "ssh_execute", "arguments": {
    "host": "10.0.0.12", "port": 22, "username": "root",
    "password": "<password>",
    "command": "hostname" } }

// ✅ the agent knows an id, the server knows the credential
{ "name": "ssh_execute", "arguments": {
    "profileId": "e07841fa-95dd-4cb1-b2de-1843d631fff3",
    "command": "hostname" } }
```

**3. Escalate — still no password.** `ssh_sudo_execute` reuses the profile's stored password for `sudo -S`; there is no password argument to leak, and the password never appears in `ps`, in the command string or in the transcript.

```jsonc
{ "name": "ssh_sudo_execute", "arguments": {
    "profileId": "ubnp049d86",
    "command": "systemctl restart nginx" } }
// → runs as root, agent receives stdout only
```

**4. Move files — same contract, no path to the credential.**

```jsonc
{ "name": "scp_write_file", "arguments": {
    "profileId": "2gfpr9pxe8l",
    "path": "/tmp/app.yaml",
    "content": "…file body…",
    "overwrite": true } }
```

Because the credential stays inside YAET, an MCP tool-call transcript, an agent session log or a CI log can be pasted into a ticket or a chat with a vendor and contains no access data. This is also what makes it safe to connect an agent to a lot of machines at once: the agent's reach is defined by the profiles you created in the GUI, and revoking one profile revokes the agent's access immediately — no prompt, config or re-deploy involved.

**Edges worth knowing**

- `profileId` is the stable selector and is resolved first when supplied. `profileName` remains a convenience alias; it matches exact names first, then unique prefixes (`"DG"` → `"DGX"`). An ambiguous prefix is an error listing the candidates (`Ambiguous profile '0 PVE Nu': 0 PVE Nuc, …`); it never guesses.
- Agent tools reject manual `host`, `port`, `username`, `password`, and `privateKey` fields with `MANUAL_CREDENTIALS_FORBIDDEN`, even alongside a valid profile. The human-only [`known-hosts` CLI](docs/headless-cli.md) retains manual host support.
- Masking stops at the credential boundary: command **output** still comes back to the agent, so do not `cat` secret files through these tools.
- The master key itself is never an MCP argument. The server resolves it in-process, in this order: `YAET_MASTER_KEY` → `YAET_MASTER_KEY_FILE` → OS keyring (see the two scenarios below).

**ACP Server (Agent Communication Protocol)**:
- **Packaged app**: the installed binary serves ACP directly, exactly like `--mcp`: `~/.local/bin/YetAnotherElectronTerm.AppImage --acp` (add `--no-sandbox --ozone-platform=headless` for agent/headless use). Before this, ACP only existed as the source entry `npm run acp`.
- **From source**: run `npm run acp` (i.e. `node back/src/adapter/cli/index.js acp`) to start the same server
- **Sessions**: create, prompt, close sessions with tools
- **Tools (21)**: the same set as the MCP server — `ssh_execute` / `ssh_sudo_execute` / `yaet_profiles`, the full `scp_*` family, `local_execute`, `exec_detach` / `exec_read` / `exec_kill`, `yaet_known_hosts`, `session_*`
- **One tool source**: ACP and MCP build their tools from the same factories (`back/src/runtime/tools/shared/*`, `back/src/runtime/exec/*`, `back/src/runtime/session/sessionAttach.js`); a parity test asserts identical names, `inputSchema` and descriptions, so the two servers cannot drift apart again
- **Shared PTY session parity**: ACP exposes the same `session_attach`, `session_send`, `session_read`, `session_close`, and `session_list` tools as MCP, while ACP protocol `session/new`, `session/prompt`, and `session/close` remain separate from the PTY `sessionId` returned by these tools.

The master key never lands in chat context — pass it via environment. Two ways to supply it to the MCP server's `env` block in the Hermes config (both point at the installed YAET binary; resolution order is `YAET_MASTER_KEY` → `YAET_MASTER_KEY_FILE` → OS keyring):

**Scenario 1 — plain env variable (simplest, agent-managed)**: export `YAET_MASTER_KEY` in the agent's own environment (`~/.hermes/.env`), then reference it in the MCP entry:

```yaml
# ~/.hermes/config.yaml
mcp_servers:
  yaet:
    command: ~/.local/bin/YetAnotherElectronTerm.AppImage
    args:
      - --mcp
      - --no-sandbox
      - --ozone-platform=headless
      - --disable-gpu
    env:
      YAET_MASTER_KEY: ${YAET_MASTER_KEY}
    enabled: true
```

**Scenario 2 — key file (`YAET_MASTER_KEY_FILE`, Docker / systemd friendly)**: keep the key in a `0600` file and point the env var at it. This suits systemd `LoadCredential` and Docker secrets, where the secret is injected as a file rather than an env var:

```yaml
# ~/.hermes/config.yaml
mcp_servers:
  yaet:
    command: ~/.local/bin/YetAnotherElectronTerm.AppImage
    args:
      - --mcp
      - --no-sandbox
      - --ozone-platform=headless
      - --disable-gpu
    env:
      YAET_MASTER_KEY_FILE: /run/secrets/yaet_master_key
    enabled: true
```

Provision that file either way (mounted file content must match the key that encrypted `~/.yaet/profiles.json`):

```yaml
# docker-compose.yml — secret mounted as a file
services:
  yaet:
    command: /opt/YetAnotherElectronTerm/yet-another-electron-term --mcp --no-sandbox --ozone-platform=headless --disable-gpu
    environment:
      YAET_MASTER_KEY_FILE: /run/secrets/yaet_master_key
    secrets:
      - yaet_master_key
secrets:
  yaet_master_key:
    file: /path/to/0600/keyfile   # chmod 600; trailing newline is stripped
```

```ini
# systemd unit — LoadCredential injects the file at /run/credentials/yaet.service/yaet_master_key
[Service]
Environment=YAET_MASTER_KEY_FILE=/run/credentials/yaet.service/yaet_master_key
LoadCredential=yaet_master_key:/etc/yaet/yaet_master_key
```

**Headless CLI**: on machines without a desktop, `doctor --fix-shim` installs the `yaet` shim, then `masterkey set` → `cloud setup` → `cloud download` → `doctor` → `--mcp`.
AppImage needs FUSE — on servers prefer the .deb.
See [docs/headless-cli.md](docs/headless-cli.md) for the full flow and command reference.

**CLI mode syncs profile secrets; it does not create them.** There is no GUI profile editor in headless mode, so create or rotate connections and their credentials in the desktop app first. Typical setup: configure all connections on your PC → sync them to your own Gitea → set up an Ubuntu Server → install Hermes → install the YAET headless CLI and run `cloud setup` / `cloud download`. Hermes can then call `yaet_profiles` and use those preconfigured remote connections through MCP without ever seeing the credentials.

### 🧩 Plugin System
- **Modular architecture**: each connection type is an independent plugin with manifest, backend, and frontend
- **10 bundled plugins**: SSH, Telnet, WinRM, Serial, SCP, SFTP, FTP, Samba, VNC, RDP — ship with the app under `plugins/`
- **External plugins**: install third-party plugins to `~/.yaet/plugins/<id>/` — they are disabled by default and must be explicitly enabled via `pluginManager.enablePlugin(id)`. External plugins that conflict with bundled plugin IDs are skipped for security
- **Self-contained backends**: external plugins resolve npm dependencies via `context.projectRequire()` or self-managed `package.json`
- **Dynamic frontend loading**: external plugin frontend bundles are loaded at runtime via IPC — no rebuild required
- **Shared UI**: plugins can reuse core components like `TerminalComponent`, `FileExplorerComponent`, and `RemoteTerminalProfileFormComponent`
- **3 example plugins**: see [`ext-plugins-example/`](ext-plugins-example/) — WebDAV, SPICE, S3
- See [docs/plugin-development.md](docs/plugin-development.md) for how to write your own plugin

### 🏗️ Architecture

YAET uses a **4-layer architecture** that separates concerns and enables multi-protocol access:

```
┌─────────────────────────────────────────────────────────────────┐
│                    Interface Layer (Adapters)                    │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────┐   │
│  │ Electron  │  │AI Chat   │  │MCP Server│  │ACP Server    │   │
│  │ IPC Adapter│ │(36 tools)│  │(stdio)   │  │(stdin/stdout)│   │
│  └─────┬─────┘  └─────┬────┘  └─────┬────┘  └──────┬───────┘   │
│        └───────────────┴─────────────┴──────────────┘           │
├─────────────────────────────────────────────────────────────────┤
│                    Runtime Layer (Logic)                         │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │ Execution (agent/human lifecycle): ingress → decision →   │  │
│  │ approval → result · policy tables · audit trail           │  │
│  └──────────────────────────────────────────────────────────┘  │
│  ┌────────────┐ ┌───────────────┐ ┌──────────────────────┐     │
│  │ RuntimeAPI │ │SessionRegistry│ │ApprovalManager       │     │
│  │(facade)    │ │(AI context)   │ │(command approval)    │     │
│  └─────┬──────┘ └───────────────┘ └──────────────────────┘     │
├─────────────────────────────────────────────────────────────────┤
│                    Plugin Layer (Connectors)                     │
│  ┌──────┐┌──────┐┌──────┐┌──────┐┌─────┐┌─────┐┌─────┐       │
│  │ SSH  ││Telnet││WinRM ││Serial││SCP  ││FTP  ││VNC  │ ...   │
│  └──────┘└──────┘└──────┘└──────┘└─────┘└─────┘└─────┘       │
├─────────────────────────────────────────────────────────────────┤
│                    Services Layer (Infrastructure)               │
│  ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌────────────┐  │
│  │ConfigService│ │SecuritySvc │ │ProxyService│ │CloudService│  │
│  │JSON I/O     │ │Encryption  │ │SOCKS/HTTP  │ │Git sync    │  │
│  └────────────┘ └────────────┘ └────────────┘ └────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

> The `AI Chat (36 tools)` box denotes Electron built-in AI Chat only. MCP and ACP are separate protocol-server adapters, and both expose the same 21 tools.

- **Runtime Layer** has zero Electron dependency — shared by all adapters
- **Plugin Layer** makes all connection types interchangeable and extensible
- **Adapter Layer** is a thin protocol bridge — adding a new interface means adding a new adapter
- **Credentials never exposed to AI** — only profile IDs cross the process boundary

## Prerequisites

- **Node.js**: 22.22.3 or newer (`engines` in [`package.json`](package.json); CI uses Node 22)
- **Angular CLI**: 22.3.x
- **Python 3.x**: Required for native module compilation
  - **Important**: If using Python 3.13+, you must install setuptools: `pip install setuptools`
- **Build Tools** (Windows):
  - Visual Studio Build Tools with "Desktop development with C++" workload
  - Or: `npm install --global --production windows-build-tools` (legacy method)

## Setup

### Initial Setup

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd yaet
   ```

2. **Install dependencies** (requires admin rights for symbolic links on first run)
   ```bash
   npm install
   ```

### Quick Install

Prefer a prebuilt release? On Linux, macOS, and Windows, run the matching one-line installer from [Quick Install](#quick-install) above — no build toolchain required.

3. **Rebuild native modules** (if installation fails)
   ```bash
   npm run rebuild-native
   ```

## Development

### Local Development

**Option 1: Single command**
```bash
npm run start
```
This automatically generates the plugin barrel file before starting.

**Option 2: Separate processes** (recommended for debugging)
```bash
# First, generate plugin barrel file
npm run generate-plugin-barrel

# Terminal 1: Angular dev server
npm run ng:serve

# Terminal 2: Electron app
npm run electron:dev
```

> **Note:** If you modify plugin code, re-run `npm run generate-plugin-barrel` or restart `npm run start`.

> **Dev/prod isolation:** local dev builds (`NODE_ENV=development`, i.e. `npm start` / `npm run electron:dev`) use an isolated data directory (`~/.yaet-debug`) and an isolated OS-keychain entry, so testing never touches your production `~/.yaet` files or master key. Your dev workspace starts empty — set a master key there once. Run `NODE_ENV=development npm run mcp` to point the MCP server at debug data.

### After Installing Electron Dependencies

If you install any npm packages used by the Electron main process:
```bash
npm run rebuild-native
```

## Testing

### Unit Tests

```bash
npm test
```

Unit tests cover domain models, pipes, utility functions, and services. Implemented with Jasmine + Karma.

### Main-Process Unit Tests

Electron main-process units (runtime, tunnels, SOCKS server, MCP server) run on the Node built-in test runner:

```bash
npm run test:main
```

The script names its spec files explicitly (`node --test <file> …`); there is no glob, so a new main-process spec has to be added to that list or it never runs.

### Integration Tests (Docker, manual)

Protocol-level tests run against **real servers in containers** (OpenSSH, ProFTPD, Samba, telnetd, x11vnc, xrdp) — not against in-process fakes. They are **not** part of `npm test`, `npm run test:main` or any build/PR workflow: run them by hand, and before/after a large refactor.

```bash
npm run test:integration:docker   # build + wait for sshd, then run the specs
npm run test:integration:down     # tear containers and volumes down
```

**Why real servers:** the same library's `ssh2.Server` and `ssh2.Client` only prove that ssh2 agrees with itself — KEX, password auth, PTY line discipline and the sftp subsystem are only trustworthy when OpenSSH is on the other end (SMB/FTP cannot be hand-written at all). Edge cases a real server is bad at (half-open sockets, host-key rotation mid-run, timeouts) use a small in-process harness instead.

**Isolation:** the test container mounts the repo **read-only** (`.:/src:ro`) with `/tmp` on tmpfs and `YAET_HOME=/tmp/yaet`, so a test that tries to write the repo fails loudly with `EROFS` and your real `~/.yaet` is unreachable. Verify it yourself:

```bash
docker compose -f test/integration/docker-compose.yml run --rm test touch /src/x   # → Read-only file system
```

Everything under `test/` is split by contract: `test/e2e/` (Playwright + Electron) and `test/integration/` (real servers in containers). The rules for writing either layer — real server, no green paint, server-side assertions, mutation verification, serial runs — are in [`test/README.md`](test/README.md); the harness internals and its pitfalls are in [`test/integration/README.md`](test/integration/README.md). Case inventory: [`test/Integration-TestPlan.md`](test/Integration-TestPlan.md).

**Integration test inventory:** The Docker suite contains 53 cases across 5 specs.

| Suite | Real service | Cases |
|---|---|---:|
| [SSH](test/integration/ssh/ssh.connector.integration.spec.js) | OpenSSH | 11 |
| [Telnet](test/integration/telnet/telnet.connector.integration.spec.js) | telnetd + SOCKS5 | 8 |
| [File explorer](test/integration/files/fileExplorer.integration.spec.js) | SFTP / ProFTPD / Samba | 31 |
| [VNC](test/integration/vnc/vnc.desktop.integration.spec.js) | x11vnc | 1 |
| [RDP](test/integration/rdp/rdp.proxy.integration.spec.js) | xrdp | 2 |

### E2E Tests

E2E tests use **Playwright + Electron** and run a full Electron app instance against the compiled Angular build. Tests verify UI interactions, IPC communication, and CRUD flows.

```bash
# Run e2e tests (no display needed under xvfb in CI)
npm run test:e2e

# Same suite with YAET_SHOW_WINDOW=1 set (the harness shows the window either way)
npm run test:e2e:headed

# Run a single test file
npx playwright test test/e2e/_2_master_key_secrets.spec.ts

# Run tests matching a pattern
npx playwright test -g "add Password Only"
```

**How it works:**
- Angular is built first (`ng build`), then Electron loads the built files
- Each test gets a fresh Electron instance with an isolated temp directory
- Mock keychain ([`security.mock.js`](back/src/adapter/ipc/security.mock.js)) replaces the OS keychain — no system creds touched. It is loaded **only during e2e tests** via [`electronMain.e2e.js`](back/src/host/electron/electronMain.e2e.js), which intercepts `require.cache` before the real `security.js` loads; the production app always uses the real OS keychain (keytar).
- Tests run **headless** in CI: the suite is wrapped in `xvfb-run` (`.github/workflows/build.yml`), so no display is needed. Locally Playwright launches the real Electron window and drives it — `npm run test:e2e:headed` only sets `YAET_SHOW_WINDOW=1`, which the current harness does not read
- CI runs the e2e suite on every version tag (`v*`) before release ([`.github/workflows/build.yml`](.github/workflows/build.yml)); the suite also runs under the sandboxed renderer, so it covers the production security posture

**Current coverage (173 E2E cases in 20 spec files, per `npx playwright test --list`; the 2 cases in `_17_remote_desktop` need the container stack and report `skipped` unless `YAET_E2E_DESKTOP_CONTAINERS=1`):**
| Section | Tests | Status |
|---------|-------|--------|
| App smoke (preload, IPC) | 4 | ✅ |
| 1. Application Startup | 7 | ✅ |
| 2. Master Key & Secrets | 19 | ✅ |
| 3. Settings Menu | 29 | ✅ |
| 3. Incompatible Settings | 4 | ✅ |
| 4. Profiles | 11 | ✅ |
| 5. Local Terminal (UI + real-PTY smoke) | 4 | ✅ |
| 5. Master-key re-encrypt (atomic, main process) | 1 | ✅ |
| 6. UI/UX | 10 | ✅ |
| 7. Proxy Management | 4 | ✅ |
| 8. Cloud Settings | 4 | ✅ |
| 9. Security Review (P0) | 9 | ✅ |
| 10. AI Chat Panel | 22 | ✅ |
| 11. AI Settings | 18 | ✅ |
| 12. Command Palette & Search | 6 | ✅ |
| 13. SSH Tunnels | 12 | ✅ |
| 14. Known Hosts (host-key approval) | 3 | ✅ |
| 15. Profile Form Refactor | 3 | ✅ |
| 16. Plugin Terminal (route wiring + failure path) | 1 | ✅ |
| 17. Remote Desktop (VNC/RDP over containers) | 2 | ⏭️ gated |

See [test/E2E-TestPlan.md](test/E2E-TestPlan.md) for the full test plan.

## Building & Releasing

### Build Installer

```bash
npm run build
```

This creates a distributable installer in the `dist` folder.

### Release to GitHub

Releases are now automated via **GitHub Actions**.

**Important**: You MUST manually upgrade the version in [`package.json`](package.json) before creating a release tag. The GitHub Action uses the version from `package.json` to build and name the release artifacts.

1.  **Update version**: Update the `"version"` field in [`package.json`](package.json).
2.  **Commit, Tag, and Push**:
    ```bash
    git add package.json
    git commit -m "chore: bump version to v8.x.x"
    git tag v8.x.x
    git push && git push --tags
    ```

**Prerequisites:**
- Ensure you have configured a `GH_TOKEN` secret in your repository (**Settings > Secrets and variables > Actions**).
- The workflow triggers automatically on any tag push matching `v*`.

**What it does:**
1. Runs the full e2e suite first (release is blocked on green e2e).
2. Triggers parallel builds on Windows, Linux (x64 + ARM64), and macOS runners.
3. Compiles the Angular frontend.
4. Builds the Electron installers (`.exe`, `.AppImage`, `.deb`, `.dmg`/`.zip`).
5. Creates/Updates a GitHub Release and uploads all artifacts.

**Released packages:** https://github.com/invince/YAET-RELEASE

## Logs

Application logs can be found at:
- **Linux**: `~/.config/yet-another-electron-term/logs/main.log`
- **macOS**: `~/Library/Application Support/yet-another-electron-term/logs/main.log`
- **Windows**: `%USERPROFILE%\AppData\Roaming\yet-another-electron-term\logs\main.log`

## Technology Stack

- **Frontend**: Angular 22, Angular Material
- **Desktop**: Electron 42
- **Terminal**: xterm.js
- **File Transfer**: ssh2 (SFTP), basic-ftp (FTP), v9u-smb2 (SMB)
- **Remote Desktop**: @novnc/novnc (VNC)
- **AI Integration**: OpenAI-compatible API, built-in function calling (36 tools)
- **Protocols**: MCP (Model Context Protocol), ACP (Agent Communication Protocol)
- **Security**: AES encryption (main process, CryptoJS), system keychain (keytar), master key never exposed to renderer
- **Plugins**: Bundled + external plugin architecture with dynamic loading