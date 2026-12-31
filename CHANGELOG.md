# Changelog

All notable changes to this project will be documented in this file.
Per-release detail only. For the major-version arc — what each `vN` made true and
what it cost — see [MILESTONES.md](MILESTONES.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [8.2.3] - 2026-12-10

Patch release fixing three regressions the real-machine headless regression
found in the out-of-process plugin runtime, plus one that only shows up on
Node 26.

### Fixed

- **Plugin errors keep their `details` across the child boundary (#337).**
  `connectorBridge` rebuilt plugin errors with `message` + `code` only, so the
  payload on `HOST_KEY_UNKNOWN` (`host`, `port`, `fingerprint`, …) was lost:
  `known_hosts probe/pin` printed `undefined` in headless and the GUI host-key
  prompt had no fields. `protocol.serializeError`/`encode` now carry `details`
  and `cause` recursively, and `rebuildError` restores them.
- **`session_attach` works under the process runtime (#338).** The session the
  registry hands out is a proxy, not an `EventEmitter`, so `watchSession`'s
  `entry.session.on(...)` threw `not a function` and the whole
  `session_attach / send / read / close` line was unusable. The remote
  connector is now an `EventEmitter` view over child events
  (`connector.event`), and `sessionAttach` also accepts a `subscribe()` seam.
- **A plugin runtime failure no longer kills the MCP/ACP process (#339).**
  `PLUGIN_CAPABILITY_NOT_IMPLEMENTED: proxyTunnel` escaped through an async
  path and terminated the stdio server (exit 1). Every async callback and timer
  in `sessionAttach` is guarded, and both headless entries install a
  host-survival guard (`runtime/platform/hostGuards.js`) that logs an
  `unhandledRejection`/`uncaughtException` and keeps serving.
- **`proxyTunnel` is really wired for out-of-process plugins (#339-B).** The
  child asks main, main opens the tunnel through its `ProxyService` and listens
  on a one-shot loopback endpoint, the child dials it and gets a real socket
  (the plugin contract is unchanged). Without a `ProxyService` the call rejects
  with a clean `PLUGIN_CAPABILITY_NOT_IMPLEMENTED`.
- **Plugin children keep their network on Node 26.** Node 26 gates
  `net.connect`/`server.listen` behind `--allow-net` under `--permission`
  (Node 22.23.1 does not gate net and rejects the flag as a bad option), so a
  sandboxed child could not open any socket there. `sandbox.planSandbox` now
  adds `--allow-net` only when the runtime accepts it (`supportsAllowNet()`).

### Testing

- `npm run test:main` **907/907** on Node 22.23.1 and Node 26.12.1.
- New specs: `mcpPluginErrorSoak.spec.js` (real stdio MCP spawn, 30 failing
  `session_attach` calls, process stays alive, stdin EOF exits 0),
  `hostGuards.spec.js` (real node process survives an unhandled rejection and
  an uncaught exception; dropping the handlers reds 3 of 4 cases),
  `pluginConnector.spec.js` (`details`/`cause`, event re-emit, proxy tunnel,
  no-`ProxyService` fallback, capability rejection),
  `sessionAttach.spec.js` (real-child attach), `pluginSandbox.spec.js`
  (`--allow-net` plan).
- Mutation-verified: dropping `details` in `serializeError`, dropping the
  `connector.event` forward, stubbing `_createProxyTunnelEndpoint`, and
  removing the host-survival handlers each turn their regression case red.

## [8.2.0] - 2026-12-10

v8 is the release where the plugin runtime stopped being a library inside the app,
the execution policy became declarative, and every agent tool call started leaving
an audit trail.

### Added

- **Bundled plugin backends run out of process, one child per plugin.** Every
  bundled backend (`ssh-terminal`, `sftp-`/`scp-`/`ftp-`/`samba-file-explorer`,
  `vnc-`/`rdp-remote-desktop`, `telnet-`, `serial-`, `winrm-terminal`) is now a
  forked node child with a restricted `require`, a frozen capability context and
  per-call IPC. The in-process escape hatch and the packaged-build fallback are
  gone — an adapter can no longer `require()` a plugin backend
  (#289/#306/#310/#311).
- **Plugin startup baseline check** (`scripts/plugin-startup.js`, wired into
  `.github/workflows/plugin-startup.yml`): boots every bundled backend for real,
  asserts that each channel declared under `ipc.invoke` is registered by the
  *child* (a manifest-declared placeholder is not enough), refuses channels the
  child was never granted, and fails if `loadAll()` forks anything. `--self-test`
  covers the six bad shapes. `https://github.com/invince/YAET/wiki/plugin-startup-baseline` records what "all
  plugins up" costs: 10 children at 612684 / 274175 KB RSS/PSS, main process
  60536 / 24044 KB (#318).
- **Plugin runtime benchmark with a gate** (`npm run bench:plugin-runtime`,
  baseline + thresholds in `scripts/bench/plugin-runtime.baseline.json`):
  subprocess p50/p95 for terminal throughput (MB/s), frame delivery and reconnect
  respawn, the in-process comparison, and a gate that fails on a regression or a
  throughput collapse (#312).
- **`general.pluginIdleReapSeconds`** (default 300 s, `0` disables): a plugin
  child that has been completely idle — no session, no in-flight call, no
  terminal, no express/connector request, no live renderer subscription — is
  stopped and forked again on the next need (#319).
- **`manifest.expressPrefix`**: a plugin declares the `/api/...` subtree it
  serves, so the app can mount a lazy entry for it (#320).
- **Execution policy + audit trail.** Every agent tool call (MCP, ACP, built-in
  AI) is checked against a verb/effect policy before it runs and recorded as
  `ingress → decision → result` in `~/.yaet/audit-YYYY-MM-DD.log`. Human actions
  (Electron IPC and the CLI) are recorded as `ingress → result` under
  `caller: ipc | plugin | cli` — they are audited, not policy-gated.
- Privilege actions refuse to run when their audit line cannot be written
  (fail-closed), and credential channels never record their arguments.
- Human actions and the agent work they trigger share one chain via
  `parentRequestId`.
- New reference: [`https://github.com/invince/YAET/wiki/execution-lifecycle`](https://github.com/invince/YAET/wiki/execution-lifecycle).
- **Plugin runtime reference for plugin authors.** `https://github.com/invince/YAET/wiki/plugin-development`
  now carries a per-key capability table (what `ipcMain`, `projectRequire`,
  `secretService`, `knownHostsService`, `expressApp`, … really are inside the
  child, including the two keys that are not implemented there yet), the
  fork/timeout/SIGKILL/crash-cleanup lifecycle in
  `https://github.com/invince/YAET/wiki/execution-lifecycle`, a hard rule in `AGENTS.md` naming the tests that
  break if a backend is ever `require()`d in the app process, and a
  troubleshooting section with three runnable diagnostics for undeclared modules,
  denied paths and missing host objects (#313).

- **Stable and beta update channels.** Settings now offers an update channel:
  `stable` follows `latest.yml` releases, `beta` follows prereleases
  (  `beta.yml`, e.g. `8.2.0-beta.1`). The CLI mirrors it with
  `yaet upgrade --channel stable|beta`, and `build:release-beta` publishes a
  prerelease.
- **Nightly beta workflow** (`.github/workflows/nightly-beta.yml`): every night
  at 20:00 UTC it builds `develop` on all four platforms and publishes a
  prerelease (`EP_PRE_RELEASE=true`), and `workflow_dispatch` can start it by
  hand with an optional ref, version and a `skip_test` switch (default off;
  when off the e2e, integration and unit suites gate the publish).
- **Release tags now run the integration suite before publishing**: `build.yml`
  calls the reusable `integration.yml` and the release matrix waits for it, so
  a container-backed failure blocks the release instead of being discovered
  afterwards.

### Changed

- **Plugins start on first need, not at boot** (#317). `loadAll()` only installs
  lazy forwarding placeholders, so a fresh window has zero plugin children; the
  first real call forks the one owner (+83 ms to ready), concurrent first needs
  share a single fork, and a failed start still reports
  `PLUGIN_RUNTIME_START_FAILED` / `PLUGIN_RUNTIME_TIMEOUT` with no in-process
  fallback. The headless/MCP path behaves identically.
- **An idle plugin is reaped, never resumed in place** (#319): the reap reuses
  the normal `stop()` (shutdown → 2 s grace → SIGKILL), leaves the lazy
  placeholders installed so the plugin stays reachable, and re-arms the connector
  proxy so the next call forks instead of talking to a dead child. No state is
  replayed — old session ids and byte streams never come back.
- Policy, approval and audit are no longer wired per adapter. `runtime/execution/`
  owns one lifecycle; MCP, ACP and the built-in AI dispatch into
  `agentExecution.run`, IPC and the CLI into `humanExecution.run`. Tool
  collections are policy-free again.
- Privilege classification is single-sourced in `runtime/policy/action.js`
  (`TOOL_VERBS` + `ENTRY_VERBS`); trusting a host key is now `privilege`.
- **Execution-policy UI** (Settings → Execution Policy): the effective rule table
  with its source and matcher, the defaults (`headless` / `ui` / `grantTtlMs` /
  `auditRetentionDays`), the active grants, one-click and by-prefix revocation,
  and a permanent red banner while `headless: "allow"` is on. A `builtin` rule can
  be retuned but not removed — that is refused in the backend, not just hidden.
  The chat approval dialog gained "Remember N min", which turns one approval into
  a grant for that scope (`profile:<id>#<verb>`).
- `withPolicy` removed.
- **One approval queue for every surface.** `runtime/policy/approvalQueue.js`
  holds the only pending table, the only timeout and the only event model; the
  AI chat's `ApprovalManager` pending map, `tunnelService`'s trusted-source
  table and `adapter/ipc/tunnels`' local map are gone. `ask` with no UI, a
  backgrounded window, a full queue or an aborted request denies immediately
  (fail-closed) instead of waiting on a timer nobody can answer.

### Breaking changes

- **BREAKING — the agent surface no longer accepts manual credentials.** The
  shared MCP/ACP tools (`ssh_execute`, `ssh_sudo_execute`, `scp_*`,
  `session_attach`, `yaet_known_hosts`) take `profileId` / `profileName` only;
  `host`, `port`, `username`, `password`, `privateKey` are gone from their
  schemas *and* rejected at runtime with `MANUAL_CREDENTIALS_FORBIDDEN`. An
  external MCP client that still passes manual connection fields must be pointed
  at a YAET profile instead. The human side (GUI, `known-hosts probe/pin`) keeps
  its manual path — the rule is about who is calling, not about the fields.
- **`ask` is fail-closed on headless surfaces.** A call that matches an `ask`
  rule with no window to ask is denied immediately (`APPROVAL_DENIED`, audited
  `via: headless`) instead of waiting on a timer nobody can answer. If you relied
  on `ask` rules running unattended, set `defaults.headless: "allow"` **and**
  `acknowledgeRisk: true` deliberately — without `acknowledgeRisk` the servers
  refuse to start rather than leaving the surface silently unpoliced.

### Fixed

- **`--mcp` on Linux and macOS ignored `~/.yaet/policy.json`.** `electronMain.js`
  intercepted `--mcp` and started its own MCP server (`new MCPServer` +
  `registerAll`) instead of going through `adapter/cli` → `adapter/mcp/index`,
  which is where the policy store is loaded and the plugin connectors are
  bootstrapped. The two copies drifted after the v8 policy work landed in one of
  them, so the shipped binary enforced only the builtin rule table on the MCP
  surface while the GUI and ACP honoured the file: a `deny` rule written in
  `policy.json` was silently a no-op for any agent talking MCP — the surface with
  the highest privilege and nobody watching. Windows was unaffected (it re-execs
  the CLI) and `--acp` already used the CLI entry. The inline block is gone;
  `--mcp` now delegates like every other entry, so `ask` also fails closed with
  `APPROVAL_DENIED` / `via: headless` there instead of running, and
  `headless: "allow"` without `acknowledgeRisk` now refuses to start instead of
  leaving the whole surface unpoliced. A spec
  (`electronMain.headless.spec.js`) fails if a second `new MCPServer` appears
  anywhere but `adapter/mcp/index.js`.

- **An `ask` policy rule written with `command.basename` / `command.pattern`
  was silently a deny.** `commandRulesFor()` folded every rule's command
  matcher into the global dangerous-command list consulted by the builtin
  `deny-exec-dangerous-command`, which sorts first, so the ask rule never fired
  and the approval banner never appeared. Only `deny` rules feed that list now
  (the per-rule matcher still handles `basename` / `pattern`), which also makes
  rules migrated from the old `safetyRules.dangerousCommands` reachable for the
  first time. An `ask` verdict reports "Requires approval." instead of "Allowed
  by policy." (#327).
- **Bundled plugin manifests were hashed over a key whitelist instead of their
  content.** `JSON.stringify(manifest, Object.keys(manifest).sort())` treats the
  array as a property whitelist at every depth, so nested fields (`backend.entry`,
  `ipcChannels.invoke`, …) were invisible to the digest and nested key order was
  never normalised — the tamper check could not see those edits. Manifests are
  now serialised with recursive key sorting, and
  `scripts/generate-plugin-hashes.js` (wired into `prebuild`) regenerates
  `plugins/manifest-hashes.json` from the same module the runtime verifies with,
  which ends the drift that made released builds log "possible tampering" about
  their own binary (#328).
- **A lazy-started plugin's HTTP routes existed ~700 ms too late.** The file
  explorers fire their first list request concurrently with the register IPC, so
  the request arrived while no route existed and the app answered 404 — the
  explorer showed an empty list, and `_25`–`_28` failed whenever they ran as a
  batch. A request under a declared `expressPrefix` whose owner is not running
  now goes through the manager's single-flight start and is re-dispatched into
  the forwarder the child just mounted; a failed start answers 503 with a code
  instead of 404, and a path outside every declared prefix still 404s without
  waking anything (#320).
- **The file explorers' first `/api` request could go out without a token.** The
  token interceptor swallowed a failed `electronAPI.invoke('get-api-token')` and
  forwarded the request anyway, so the token gate answered 403 and the list
  stayed empty. The token lookup is now single-flight, retried while the
  preload/IPC is still coming up, and a request is never forwarded without the
  header — after the retries it fails with `API_TOKEN_UNAVAILABLE`. The file list
  is only created after the session register invoke resolved, and the four
  explorer sessions await `connect()` before the tab is marked connected (#321).
- **External plugin session frames render their element.** The `yaet-plugin://`
  shell loaded the frame client before the plugin bundle, so the init message
  could arrive before `customElements.define()`: the element was created as an
  unknown `HTMLElement`, never upgraded, `setSession()` was skipped, and the frame
  still reported ready — a blank tab with no error (#314). The bundle now loads
  first, the client waits for `customElements.whenDefined()` and reports
  `plugin:error` when the element never appears, and the frame CSP allows
  `connect-src ws://localhost:* ws://127.0.0.1:*` so a plugin can reach its own
  local bridge (without it every remote-desktop plugin died silently).
- **Host-key failures no longer leak the address.** `SSH host key for
  203.0.113.9 has changed` handed an agent the remote address it is otherwise
  never told; both host-key errors now name the profile (with the hop number for
  jumper legs). The fingerprint stays, `err.details` keeps host/port for the GUI
  approval modal, and the manual `known-hosts` CLI path is unaffected.

- **SSH (and any dependency-loading plugin) showed a black terminal in packaged
  builds.** The plugin child runs under the Node permission model; Node's
  package-type lookup above `app.asar` read `package.json` candidates on the
  real filesystem and was denied with `ERR_ACCESS_DENIED`, so `require('ssh2')`
  failed at bootstrap and the session never opened. The archive's real parent
  directory is now readable (`asarParentDirs()` in `pluginRuntime/sandbox.js`).
- **Installing the example plugins failed in packaged builds** with "3 plugins
  failed to install". `fs.cpSync` is not asar-aware, so copying
  `ext-plugins-example/<id>` out of `app.asar` hit ENOENT; the install now walks
  the tree with the asar-aware fs calls. Covered by `pluginHandler.spec.js` and
  the plugin-manager e2e.

- **Two e2e flakes fixed at the source**: the terminal-search spec read its
  decorations before the render tick (now polled) and four workers could race
  `spawn ETXTBSY` on the same electron binary (now retried on that error only).

### Security

- **RDP certificates are now pinned (trust-on-first-use).** The proxy still runs
  with `rejectUnauthorized: false` — RDP hosts present self-signed certificates
  and `maxVersion: 'TLSv1.2'` is already there for the key-usage problem, so
  strict chain validation would break every existing connection — but the leaf
  certificate is now pinned per `host:port` in `rdp_known_hosts.json` (app config
  dir, tmp+rename, mode 0600, corrupt file degrades to "nothing pinned"). First
  connection records the fingerprint and continues; a pinned host presenting a
  different certificate is refused with `RDP_CERT_CHANGED` carrying both
  fingerprints; `trustRdpCertificate()` re-pins deliberately.
- **The SSH connection pool no longer hashes passwords.** `authFingerprint()`
  used an unsalted SHA-256 of the password / private key / passphrase as a pool
  key. The pool never needed a digest of the secret, only an identity for it, so
  it now returns a random UUID cached per distinct secret value for the process
  lifetime. No credential reaches `createHash`/`createHmac` any more; the pool
  key is still a digest, but only over non-secret material.
- **Removed two dead CodeQL suppression comments** (`cloud.js`,
  `connectors/local.js`). GitHub code scanning ignores `codeql[…]`/`lgtm[…]`
  markers, so the comments claimed a suppression that was not happening while the
  alert stayed open. They are replaced with a note describing what the code
  actually does (the `v2:` AES-256-GCM envelope, key wrapped with
  PBKDF2-HMAC-SHA256) and that a reappearing alert must be dismissed with a
  reason.

### Testing

- `npm run test:main` **891/891**.
- `npm run test:integration:docker` **90/90** (real sshd, telnetd, proftpd, samba,
  VNC bridge, RDP proxy, git-remote).
- Front unit suite green with the coverage gate (statements 60 / branches 40 /
  functions 50 / lines 60).
- A packaged-binary probe that drives `--mcp` and `--acp` against a temporary
  `YAET_HOME`, asserting deny / ask-fail-closed / allow / builtin-dangerous /
  unknown-tool audit / `headless:"allow"` ± `acknowledgeRisk` on both surfaces.
- `node scripts/plugin-startup.js` green on both entries with `children at
  prepare 0`, `--self-test` rejecting all six bad shapes;
  `npm run bench:plugin-runtime` gate **PASS** (terminal p50 194.7 Mbps, frame p95
  0.513 ms, reconnect p95 114 ms).

## [8.0.3] - 2026-12-04
### Fixed
- **CLI subcommands run on servers again**: `upgrade`, `doctor`, `cloud`, and `masterkey` were executed *inside* the Chromium process. With no `$DISPLAY` Chromium aborts with `Missing X server or $DISPLAY` — and even with the headless platform it quits the moment the entry module returns, killing every in-flight network call: `upgrade --check` printed `current version` / `install layout` and then died before reaching the release lookup. As root it could not even start without `--no-sandbox`. The CLI branches now re-exec the same binary as **pure Node** (`ELECTRON_RUN_AS_NODE=1`, stdio inherited, exit code propagated) — no Chromium, no sandbox, no display, a real Node event loop. This is the same re-exec the Windows `--mcp` path already used
- **Root still has to pass `--no-sandbox` to Electron itself**: that refusal (`Running as root without --no-sandbox is not supported`) happens in C++ before any JavaScript, so the re-exec cannot bypass it. It is nevertheless harmless now — the switch is stripped before the subcommand sees argv, so `upgrade --check --no-sandbox` works as root while `doctor`/`cloud`/`masterkey` no longer reject it
- **Chromium switches are filtered out of subcommand argv**: `--no-sandbox` / `--ozone-platform=headless` (which a root or display-less host must pass to Electron at all) reached the subcommand parser and produced `Unknown option: --no-sandbox`; they are stripped before the re-exec, while real flags (`--check`, `--file`, `--fingerprint`, …) pass through untouched
### Testing
- Verified on a display-less host with no flags reaching the subcommands: `electron . upgrade --check --no-sandbox` → full output + `already up to date.`; `doctor` → `all checks passed`; `masterkey check` → `OK: key from keyring decrypts profiles.json`; `upgrade bogus` → `Error: Unknown option: bogus` with exit code **1** (propagation through the re-exec confirmed)
- `ELECTRON_RUN_AS_NODE=1 <binary> <asar>/src-protocol/cli.js upgrade --check` works with no switches at all — the fallback path for machines that cannot start Chromium

## [8.0.2] - 2026-12-03
### Added
- **`upgrade` is usable on `/opt` (deb/rpm) installs**: it used to refuse outright, since only an AppImage can replace itself. It now resolves the release `.deb` for this machine's architecture (`_amd64` / `_arm64`) and prints the exact `curl` + `sudo apt-get install` commands, exiting **2** to mean "update available, manual step required". Nothing is downloaded or executed on the user's behalf, so no elevated rights are involved
### Fixed
- **`upgrade` could not run on a root install at all**: Electron aborts in C++ before any JS runs when the app is root without `--no-sandbox`, and `runUpgrade()` then rejected that flag as `Unknown option`, leaving the command unusable on exactly the headless boxes it was written for. Electron/Chromium switches (`--no-sandbox`, `--ozone-platform=…`, `--disable-gpu`, …) are now ignored, while unknown *positional* tokens are still an error so typos don't silently no-op
- **`upgrade --check` bailed out before comparing versions**: the `/opt` layout branch threw `unsupported install layout` before the release was even fetched, so a deb install could not even answer "am I current?". The version comparison now runs first for every layout
### Testing
- `node --test src-protocol/upgrade/command.spec.js` → 8/8: switch-tolerant argument parsing (still rejects stray positionals), `process.arch` → deb suffix, asset pick per arch, the printed `curl`/`apt-get` lines, and the atomic AppImage replace
- Live check against the published release: on a `/opt` 8.0.1 box `upgrade --check` prints `latest release: v8.0.1` / `already up to date.` exit 0; with the manifest faked to 8.0.0 it prints `update available: 8.0.0 -> 8.0.1` plus the `_arm64.deb` download and install commands, exit 2

## [8.0.1] - 2026-12-03
### Changed
- **Dependabot advisories closed without breaking the native build**: `tar` is back to a single 8.1.2 instance for the whole tree (was pinned to a vulnerable 7.5.24 for node-gyp), `dompurify` moved to `^3.5.1`, and `npm audit` reports 0 vulnerabilities
### Fixed
- **CI header priming runs under bash on every runner**: the new priming step used bash syntax, so the `windows-latest` leg died with `NG_VERSION=$(...) is not recognized as a name of a cmdlet`; it now pins `shell: bash` and uses `mktemp -d` instead of `$RUNNER_TEMP`
- **Release jobs build on the right Node**: `build.yml` still pinned `node-version: 20` while the app had moved to Angular 22, so every matrix leg died in `Build Angular` with `The Angular CLI requires a minimum Node.js version of v22.22.3` (only `ubuntu-24.04-arm` reported it; the others were cancelled by fail-fast). The release job now uses Node 22 like the e2e job, and `engines.node` is `>=22.22.3` so a local build fails with a clear message
- **`ng test` works again**: `karma.conf.js` still required `@angular-devkit/build-angular`, removed in Angular 21 (`Cannot find module …/plugins/karma`); and the global `glob → minimatch ^11` override had broken glob 7, which karma and `@electron/asar` use (`TypeError: Cannot read properties of undefined (reading 'charAt')`, then "You need to include some adapter that implements __karma__.start"). Karma now loads from `@angular/build` and the override is version-qualified (`glob@^7 → minimatch ^3.1.2`), keeping minimatch 11 for newer globs; the ARM64 leg installs Playwright's Chromium because `chromium-browser` is a snap transitional package on Ubuntu 24.04. 301/301 tests, coverage 66% statements / 51% branches
- **node-gyp no longer needs its own tar**: node-gyp 12 pipes the header tarball through `tar.extract(Ellipsis)` as a transform, which tar 8 rejects (`TypeError: extract needs input or file`); CI now pre-populates node-gyp's header cache (running `node-gyp install` from outside the workspace so npx resolves node-gyp's own nested tar), so the code path is never reached and the tree keeps a single patched tar
### Testing
- `npm run test:main` passes 216/216; `npm run build:angular` and `electron-builder --linux dir` verified locally with the restored tar 8

## [8.0.0] - 2026-12-03
### Added
- **Packaged ACP entry point (`--acp`)**: the installed binary now serves the ACP server the same way it already served `--mcp` — intercepted in `src-electron/electronMain.js` before any Electron/GUI require, reading `src-protocol/` from the asar, with the same Windows `ELECTRON_RUN_AS_NODE` re-exec. Previously ACP existed only as the source entry (`npm run acp`), so a packaged install silently fell through to the GUI and died with `Missing X server or $DISPLAY`
- **Bounded output capture in the execution layer**: `outputCapture.createStreamCapture()` keeps at most `maxOutputBytes` per stream in memory while still counting every byte, so a 20 MB `yes`/`cat big.log` is data (capped + `totalBytes`) instead of a `maxBuffer` error; `toolResult.buildExecResult()` now accepts the capture metadata instead of re-measuring a fully buffered string
- **SSH exec paths are capped, not unbounded**: `exec()`, `execWithSudo()`, `execOnLiveSession()` (and `execWithSudoOnLiveSession()`) take an optional `opts` third argument (`maxOutputBytes`, `spill`) — omitted means the legacy unbounded behaviour for GUI/terminal callers, while MCP/ACP pass the 64 KiB cap; the pool's `liveExecutor` forwards `opts`
- **`local_execute` runs on `spawn` instead of `child_process.exec`**: no `maxBuffer: 10MB` cliff, both streams captured through the bounded collector, a timeout kills the whole process group (a `sleep` grandchild can no longer stall the call) and returns `ok:false, code:"TIMEOUT"` with the partial output
- **Disk spill for genuinely huge output**: `capture:"disk"` on `ssh_execute`/`ssh_sudo_execute`/`local_execute` streams the FULL output to `/tmp/yaet-mcp-output-*` while memory keeps only the first cap, and the result carries `outputId` + `spillBytes`; page it back with `exec_read({ outputId, offset, limitBytes })` (binary payloads come back base64-flagged). Guards: 256 MiB per output, 1 GiB shared budget (`YAET_MCP_SPILL_MAX_BYTES` / `YAET_MCP_SPILL_MAX_TOTAL_BYTES`), 20 retained entries (`YAET_MCP_SPILL_MAX_ENTRIES`), 60 min retention (`YAET_MCP_SPILL_RETENTION_MS`) and best-effort cleanup on exit
- **Documentation**: `README.md`, `README.cn.md`, and `AI-Integration.md` now document `profileId` as the preferred profile selector, `yaet_profiles` returning `{id,name,type}`, and MCP SCP file-contract behavior
### Changed
- **Angular 22**: the app moved from Angular 20 to 22 (two upgrade passes), including the CLI/build toolchain and the form/token scaffolding
- **MCP/ACP no longer expose tunnel tools**: `tunnel_list`, `tunnel_open`, and `tunnel_close` were removed from both protocol surfaces, along with the shared headless tunnel runtime. Tunnel lifecycle stays in the Electron GUI/CLI so an agent cannot start a public tunnel or bypass the per-connection approval flow
### Fixed
- **ACP malformed input no longer kills the server**: `runStdio` scoped `request` inside `try`, so the `catch` threw `request is not defined` and exited on the first non-JSON line; the request is now reset per line and the server keeps serving
- **ACP `session/prompt` no longer leaks PTY sessions**: the prompt handler invoked every registered tool with prompt arguments, so `session_attach` spawned a local shell per prompt that the ACP `sessionId` could never close; stateful `session_*` tools are now excluded from `session/prompt`
- **`scp_delete_file` blocks legacy `name` traversal**: the legacy `path` + `name` form used to accept `..`, `/`, and `\\`, allowing a delete outside the intended directory; `name` must now be a single path segment and the form is covered by regression tests
- **Audit log scrubbing and SCP probe/job hardening**: command secrets are scrubbed before they reach `audit.log`, SCP probes no longer assume a single stat shape, and detached jobs validate their tracked pid on every read/kill
- **CI could not build node-pty**: `overrides: { tar: ^8.1.0 }` also forced node-gyp onto tar 8, so `npm ci` failed on the release runner with `TypeError: extract needs input or file`; the build now primes node-gyp's header cache (see 8.0.1)
- **`cpu-features` broke the Angular build on CI**: the `cpu-features` stub was declared as a `file:` *override*, which npm resolved against ssh2 and then never materialized, leaving a dangling symlink that made every sass import fail with `ENOENT: ... stat 'node_modules/cpu-features'`; it is a normal `file:` dependency now
### Testing
- `npm run test:main` passes 216/216. Bounded-output work adds: cap boundary/exact-fit/multi-byte-split/zero-cap capture tests, the three SSH exec paths driven through a faked `ssh2` client (1 MB in, 64 KiB kept, exact `totalBytes`), pool `opts` passthrough, `local_execute` at 5 MB and 20 MB without a `maxBuffer` error, timeout-with-partial-output, spill paging/quota/retention, and `exec_read({ outputId })` end to end
- Source stdio smoke/regression also covers MCP/ACP result-contract, ACP↔MCP tool parity, SSH-pool reuse/retry, `yaet_known_hosts` probe/pin, shared `session_attach`, and that a failed SSH handshake leaves the server alive; measured on this box: 200 MB of output through `local_execute` peaks the server at +39 MiB RSS (truncate mode) and 500 MB stays inside the 256 MiB per-output spill quota

## [7.9.0] - 2026-12-02
### Added
- **MCP remote file metadata tools**: `scp_stat`, `scp_rename`, `scp_mkdir`, and `scp_chmod` operate on absolute remote paths through the same profile resolver; `scp_rename` accepts an absolute `target` or a same-directory `newName`, refuses existing targets with `TARGET_EXISTS`, and `scp_chmod` uses a safe octal mode whitelist instead of arbitrary world-writable modes
- **ACP full tool parity**: ACP's tool list is now built from the same factories as MCP (`src-protocol/acp/tools.js`), so ACP exposes all 21 tools — `yaet_profiles`, the whole `scp_*` family, `exec_detach`/`exec_read`/`exec_kill`, and `yaet_known_hosts` included — instead of a hand-written 11-tool subset that had already drifted from the MCP schemas; `createAcpTools()` also rejects duplicate registrations
- **MCP/ACP PTY session tools**: `session_attach` opens an SSH or local PTY and returns a process-local `sessionId`; `session_send` and `session_read` return captured PTY deltas by byte offset, `session_list` lists sessions tracked by the current server process, and `session_close` releases a session (default caps: 50 tracked sessions, 60-minute closed-session retention, 1 MiB per-session output buffer; `YAET_MCP_SESSION_MAX_BUFFER_BYTES` overrides)
- **ACP PTY session parity**: ACP now exposes the same shared `session_attach`, `session_send`, `session_read`, `session_close`, and `session_list` tools as MCP, while ACP protocol `session/new`, `session/prompt`, and `session/close` remain separate from PTY `sessionId` values
- **MCP detached exec tools**: `exec_detach` starts a background command and returns a tracked pid, `exec_read` reads stdout/stderr by byte offset with `limitBytes` capped by `YAET_MCP_MAX_OUTPUT_BYTES`, and `exec_kill` accepts only pids spawned by the same MCP server (default in-memory tracking caps: 200 jobs, 60-minute retention)
- **Documentation**: `README.md`, `README.cn.md`, `AI-Integration.md`, and runtime/protocol docs now separate the Electron built-in 36-tool AI Chat surface from the MCP and ACP protocol-server surfaces, which both expose the same 21 tools
- **MCP/ACP SSH connection reuse**: one authenticated connection is kept per profile for a short idle window (default 60s, 100 uses; `YAET_MCP_SSH_POOL_TTL_MS`, `YAET_MCP_SSH_POOL_MAX_REUSES`, disable with `YAET_MCP_SSH_POOL=0`), with credential/known_hosts fingerprint invalidation and a single fresh-connection retry
- **MCP headless host keys**: `yaet_known_hosts` exposes `list`/`probe`/`pin`; `probe` returns the presented key and `pin` stores it only when the supplied SHA256 fingerprint matches exactly, preserving fail-closed behavior
- **MCP SCP file contract**: `ssh_*` and `scp_*` MCP tools now expose `profileId` as the preferred stable profile selector while keeping `profileName` as a convenience alias; profile lookup tries exact id first, then exact name, then unique prefix matching across names and ids
- **MCP SCP path safety**: `scp_read_file`, `scp_write_file`, and `scp_delete_file` require absolute remote paths, `scp_list_files` normalizes and defaults to `/`, and shared remote-path helpers prevent parent-directory joining mistakes
- **MCP SCP write/delete semantics**: `scp_write_file` verifies the parent directory, rejects existing targets unless `overwrite:true` (using an exclusive create so the no-clobber check stays atomic), returns `{path,parent,name,bytesWritten,overwritten}`; `scp_delete_file` accepts full absolute `path` or legacy `path` + `name`, validates that the target is a file, and returns `{deleted:{path,parent,name}}`
- **Structured SCP errors**: MCP SCP failures return `ok:false` with `code` values such as `PATH_NOT_ABSOLUTE`, `CONTENT_REQUIRED`, `PARENT_NOT_FOUND`, `PARENT_NOT_DIRECTORY`, `PATH_NOT_FOUND`, `PATH_IS_DIRECTORY`, `TARGET_IS_DIRECTORY`, and `FILE_EXISTS`
- **Shared exec result envelope**: MCP and ACP exec-style tools (`ssh_execute`, `ssh_sudo_execute`, `local_execute`) now return `{ok, exitCode, stdout, stderr, truncated, totalBytes, hint}`; nonzero exit codes are command data and keep `ok:true`
- **Protocol-level output caps**: stdout/stderr are capped before entering JSON-RPC results, default 64 KiB per stream, override with `YAET_MCP_MAX_OUTPUT_BYTES`; capped results include `truncated:true`, `totalBytes`, and a pagination/narrowing hint
- **Structured SCP paging**: `scp_read_file` accepts `offset`/`limit`/`maxBytes` and returns `{content,truncated,totalBytes,binary,hint}`; `scp_list_files` accepts `limit`/`offset`/`sort` and returns page metadata (`total`, `offset`, `limit`, `truncated`)
- **ACP timeout tuning**: ACP `ssh_execute`, `ssh_sudo_execute`, and `local_execute` accept `timeoutSeconds`, matching the MCP tools and removing the old hard-coded SSH/local 30s assumptions
### Changed
- MCP and ACP server success paths now mark structured results with `isError:true` only when the tool result itself reports `ok:false`; SSH auth/host-key/tool failures return readable `ok:false` envelopes instead of crashing
- `ssh_sudo_execute` connector output now preserves raw stdout/stderr so structured result builders can keep stream separation intact
### Fixed
- **Headless SSH failures no longer kill the server**: `SshTerminalSession` emitted `'error'` on a bare `EventEmitter` when a handshake failed (wrong password, closed port, unknown host key). With no listener — the MCP/ACP case — Node throws `ERR_UNHANDLED_ERROR` and terminates the whole protocol server mid-session; the emit is now guarded and the failure still reaches the caller through the connect promise
- **SCP tools construct the explorer correctly**: `createSCPTools()` called the production `ScpFileExplorer` class without `new`, so every `scp_*` call failed with `Class constructor ScpFileExplorer cannot be invoked without 'new'` while injected-factory unit tests stayed green
- Local and SSH execution no longer flatten command failures into protocol errors or lose stderr/exit-code information
- `ssh_sudo_execute` now tries passwordless `sudo -n` when no profile password is stored, so NOPASSWD sudo keeps working; `SUDO_PASSWORD_MISSING` is returned only when sudo actually requires a password
### Security
- **MCP plaintext password gate**: manual-mode `password` in SSH/SCP MCP and ACP tools is rejected by default with `PLAINTEXT_PASSWORD_FORBIDDEN` and an error message pointing to `profileName`; set `YAET_MCP_ALLOW_PLAINTEXT=1` (also accepts `true`/`yes`) as an explicit escape hatch
### Testing
- `npm run test:main` plus a stdio probe covering the MCP/ACP result contract, SSH-pool reuse/retry, `yaet_known_hosts` probe/pin, PTY `session_*` contracts, SCP path/error codes, and ACP↔MCP tool parity

## [7.8.1] - 2026-12-01
### Added
- **One-line installers**: `install-macos.sh` and `install.ps1` archive the packaged app into `~/.local/bin`/`%LOCALAPPDATA%` and can be re-run to upgrade in place
### Fixed
- **SSH output no longer corrupts multi-byte characters**: the SSH, Telnet and Serial connectors wrote `data.toString()` per chunk, so a UTF-8 character split across two TCP chunks turned into U+FFFD during heavy output; a `StringDecoder` now carries the partial bytes across writes
- **Clipboard paste goes through xterm**: pasting used to inject raw text into the pty, so multi-line pastes executed line by line and desynced the line editor; the paste now uses xterm's bracketed-paste path
- README (EN/中文) updated for the new installer flow and the current feature set

## [7.8.0] - 2026-11-27
### Added
- **RDP on Linux and macOS**: native `ironrdp-wasm` proxy path, RDP plugin form/validation updates, and platform-specific session handling
- **VNC text copy/paste**: clipboard push into the remote session, Ctrl+V paste shortcut forwarding, and per-tab active-session guards
- **SSH session metrics**: opt-in CPU/RAM/disk polling over the active SSH connection, shown in the bottom toolbar with warning/critical levels and a 3s interval
### Changed
- **Profile form refactor**: shared `ProfileFormBase`, auth validators and model-form bridge replace duplicated FTP/RDP/Samba/Serial/VNC/custom/remote-terminal form logic; added unit/e2e coverage
### Fixed
- n/a

## [7.7.1] - 2026-11-14
### Added
- **MCP SSH key auth**: profile resolution now supports `SSH_KEY` secrets (private key + optional passphrase), so MCP `ssh_*` tools can use key-only profiles
### Changed
- Release workflow now auto-bumps `develop` to the next patch version after a tag release
### Fixed
- n/a

## [7.7.0] - 2026-11-10
### Added
- **CLI `upgrade` command**: `yaet upgrade` (and `yaet upgrade --check`) detects the install layout (AppImage in `~/.local/bin` vs /opt system install), compares the current version with the latest release of `invince/YAET-RELEASE`, and for AppImage installs downloads the new AppImage (direct asset link, `latest-linux.yml` fallback — same logic as `install.sh`) and replaces it atomically; system/source installs print upgrade guidance instead
### Security
- Closed CodeQL code-scanning alerts with least-privilege workflow permissions and documented suppressions at the reported lines
- Cleared all Dependabot/npm audit alerts (60 → 0), including `simple-git`, `dompurify`, `basic-ftp`, `multer`, Electron and Angular updates
### Changed
- Playwright 1.65.0 for Ubuntu 26.04 CI runners; e2e suite verified
### Fixed
- n/a

## [7.6.0] - 2026-11-07
### Changed
- Headless test mode now creates the BrowserWindow hidden (`--headless`), and tunnel-delete e2e waits for the confirmation dialog state
### Fixed
- n/a

## [7.5.1] - 2026-11-06
### Added
- **Headless host-key CLI**: `yaet known-hosts probe|pin|import|list` for MCP/ACP hosts without a renderer; `pin` stores only an exact user-confirmed SHA-256 fingerprint and exits with distinct unknown/changed-key codes
### Changed
- SSH host-key errors now carry `keyType` and `sha256` in the error message so headless callers can relay the fingerprint for out-of-band approval
### Fixed
- Tunnel cloud-sync fix; restored the delete-error path and node-mode MCP/ACP launch
### Testing
- `npm run test:main` covers known-hosts, tunnels, SOCKS and runtime units

## [7.5.0] - 2026-10-14
### Added
- **SSH tunnels (local/remote/dynamic SOCKS5) as first-class citizens**: stored in encrypted `tunnels.json` (own save/reload IPC + manifest + `Tunnel` cloud-sync checkbox); each tunnel binds forwarding params with a connection — either an existing SSH profile or an adhoc host with secret ref / inline login+password / optional proxy; legacy profile-embedded rules auto-migrate on load (id-preserving, source cleared)
- **Tunnel manager CRUD**: add/edit dialog with live direction hints, per-tunnel start/stop, stop-all, traffic/uptime/error display; command palette TUNNEL group reads the tunnel store
- **Public server bind for -R with per-connection approval**: `remoteBind` option per remote tunnel (loopback default, `0.0.0.0` for server-LAN exposure); every inbound connection on a public tunnel pops an approval dialog (tunnel, source IP:port, allow-once/deny plus trust-this-IP-10-min), fail-closed on deny/timeout (60s)/tunnel stop; trust is per tunnel+source in main-process memory, cleared on stop; LAN badge in the manager
- Per-tunnel dedicated ssh2 connection with auto-reconnect (backoff, 10 attempts), byte counters, `will-quit` cleanup
- **Tunnel security posture**: loopback-only local listeners (non-loopback bind rejected server-side); renderer sends only `{tunnelId}`, tunnel re-read + re-validated in main (`RuntimeAPI.resolveTunnel`); adhoc passwords encrypted at rest like profile login auth
- **In-terminal search (Ctrl+Shift+F)**: `@xterm/addon-search` integration — live incremental search, Enter/Shift+Enter next/previous, match counter (`1/2`), no-results hint, case/whole-word/regex toggles, Esc to close; SSH terminals get a toolbar button, others a floating search button; Ctrl+Shift+F only opens search on the active tab (`TerminalInstanceService.searchRequest$`)
- **Command palette (Ctrl+K)**: fuzzy subsequence search dialog with Profiles (connect), Open Tabs (switch) and Actions (new terminal, menus, AI chat, splits, tab cycling) groups; `↑↓↵Esc/Home/End` + `Ctrl+N/P` navigation, `<mark>` match highlight
- **SSH jumper/bastion support**: connect to a jump host, open a `direct-tcpip` channel, and dial the final target through it for terminal, exec and sudo paths
- **Known-host management**: encrypted `known_hosts` store, GUI approval modal for unknown/changed keys, settings-page manager, and MCP resources/prompts for host-key operations
- **i18n**: `TUNNELS.*` + `SHORTCUTS.TOGGLE_TUNNELS` + `COMMAND_PALETTE.GROUP_TUNNEL` + `COMMAND_PALETTE` and two `SHORTCUTS` keys in en/zh/de/es/fr
### Fixed
- xterm resize issue when the terminal pane changes size
- e2e main-process `decrypt` mock now performs real AES (was a `'{}'` stub that blinded all main-side profile reads in tests)
- `Compatibility` moved from `main.ts` to `app/compatibility.ts` (breaks the service→main→app.component→cloud.service evaluation cycle that crashed karma bundles with `ProfileService` TDZ errors)
### Testing
- **`npm run test:main`**: Node built-in test runner for main-process units (48 tests: rule validation, SOCKS5 handshake on real loopback sockets, tunnel lifecycle with fake ssh2 connection, `resolveTunnel` profile/adhoc/secret/proxy paths incl. a fake HTTP-CONNECT proxy)

## [7.4.9] - 2026-10-06
### Fixed
- Sudo command chains (`cmd1 && cmd2`) now wrap each segment, so the second command also runs under sudo

## [7.4.8] - 2026-10-03
### Added
- **AI chat streaming**: SSE output support and incremental message rendering
### Changed
- AI chat UI/UX overhaul (header, history, input, messages, tools)
- Local terminal path handling fixed in AI chat tool calls
### Fixed
- AI chat e2e/security coverage updated for the new backend IPC path

## [7.4.7] - 2026-09-24
### Added
- **MCP on Windows**: MCP server launch/path handling now works on Windows
### Fixed
- Logger path/console behavior under Windows
### Changed
- MCP/ACP launcher uses the shared protocol entry point on all platforms

## [7.4.6] - 2026-09-18
### Changed
- Electron upgraded; lockfile and e2e workflow updated for the new runtime
### Security
- Dependency refresh included the npm/yarn group updates
### Fixed
- n/a

## [7.4.5] - 2026-09-18
### Added
- **Headless cloud setup**: `yaet cloud setup` to configure sync on servers without the GUI
- **Settings backup**: GUI/IPC backup for settings data
- **`doctor --fix-shim`**: creates the `yaet` shim automatically
### Changed
- `install.sh` improved (AppImage/.deb/headless paths)
### Fixed
- n/a

## [7.4.4] - 2026-09-12
### Fixed
- macOS terminal startup/path issues
- Auto-updater behavior on macOS

## [7.4.2] - 2026-09-11
### Changed
- Headless CLI follow-up fixes
### Fixed
- Sudo in packaged builds (sandbox removal); underscore glyph clipping by setting line-height to 1

## [7.4.1] - 2026-09-08
### Added
- **Headless CLI**: `doctor`, `masterkey` and `cloud` commands plus documented install/bootstrap flow for servers and containers
- **Dev/prod isolation**: `NODE_ENV=development` uses `~/.yaet-debug` and a separate keytar identity
### Fixed
- QR-code display
- Local terminal close behavior
### Changed
- Documentation updated for headless deployment

## [7.3.0] - 2026-09-05 Sept review
### Security
- **Express `/api` auth hardening**: Missing/wrong token returns 403 (`timingSafeEqual`); loopback assertion; CORS whitelist (P0-S1)
- **Express loopback binding**: Listen on `127.0.0.1:13012` instead of `0.0.0.0` (P0-S2)
- **Master key never leaves renderer**: `masterkey.get` → `masterkey.exists` + `masterkey.match` (main process timing-safe comparison) + `crypto.encrypt/decrypt` (main process encryption); renderer CryptoJS dependency removed (P0-S5)
- **External plugin Phase 1-4 security hardening**: `npm install --ignore-scripts`; restricted IPC wrapper (manifest-declared channels only); restricted secretService wrapper; external plugins default `disabled` (must be explicitly enabled via `enabled.json`); manifest SHA-256 integrity check; optional HMAC-SHA256 signature; `secretService` filtered by `secretTypes`; `projectRequire` whitelist; CSP removes `unsafe-inline`/`unsafe-eval`, frontend blob URL loading (P0-S4)
- **local-file path traversal fix**: save-temp folder whitelist + resolve double assertion; open rejects executable extensions; read 2MB cap; watch limit 20 (P0-S6)
- **readFrontend path traversal fix**: charset + discovered ID set + resolve assertion (P0-S7)
- **customSession arbitrary binary fix**: Removed `parseCommand()`; switched to `shell:true` + `extractProgramName()` + `validateExecutable()`; process tracking + 5-minute timeout reaper (P0-S8)
- **AI secret/proxy privilege escalation fix**: `executeTool` ignores AI-passed `secretId/proxyId`, uses profile-bound credentials only; 16 tool schemas remove `secretId/proxyId` parameters; `listProfiles()` returns only `{id, name, type}` (P0-1)
- **AI terminal_open approval + chunk bypass fix**: `terminal_open` added to `SENSITIVE_TOOLS`; `*_write/delete/rename/copy/move/create/download` all go through approval; `_isDangerous` segments by `; && ||`/newlines, strips `sudo/su` + flags/`VAR=`/wrappers, basename comparison, fullwidth space normalization, regex try-wrap (P0-2)
- **AI download sandbox**: `localPath` must fall within download directory; base64 capped at 512KB (P0-3)
- **AI regex ReDoS protection**: `_sanitizeRules` pre-compiles: max 50 rules, nested quantifier heuristic discard, invalid discard (P0-4)
- **Renderer sandbox enabled**: `sandbox:true` (P0-S3); preload rewritten sandbox-compatible (no Node builtins, plugin channel allowlist fetched via sync IPC from main, fail-closed); verified by e2e under sandbox + real plugin-channel call
### Changed
- **File explorer factory**: SCP/SFTP/FTP/Samba four-file backend merged into `file-explorer-backend.factory` (eliminated ~300 lines of mirrored code)
- **VNC handler cleanup**: Removed redundant VNC handler code
- **SSH DEBUG log gating**: ssh2 `debug` callback now attached only when `SSH_DEBUG=1` and logged at `debug` level (off by default, no more wire-protocol log spam)
- **ai-chat styles split**: `ai-chat.component.scss` (695 lines) split into 7 partials (`_header`, `_history`, `_messages`, `_input`, `_message-content`, `_tools`, `_resize`); entry file only composes them via `@use`
- **Global styles actually load under hardened CSP**: production build disables `inlineCritical` CSS — the `media="print" onload` deferred-stylesheet pattern relied on an inline `onload` handler that the P0-S4 CSP (`script-src` without `unsafe-inline`) blocks, leaving the whole global stylesheet print-only (modals/menus unstyled, e2e Add buttons unclickable). Now emits a plain `<link rel="stylesheet">`
- **E2E fixes**: real-PTY test pierces `app-terminal` ShadowDom when reading the xterm buffer; profile tag-dirty test waits for the cleared name field after Add Profile (avoids filling the stale form)
- **Dev/prod isolation**: local debug builds (`NODE_ENV=development`) now use `~/.yaet-debug` plus a separate keytar identity (`io.github.invince.YAET.debug`), so testing can never read or overwrite production config files or the production master key; the active dir/identity is logged at startup
### Added
- **AI function cancellation**: AbortController real cancel (loop + HTTP + tools); configurable 120s timeout; input param non-pollution; token budget cutoff (P1-1)
- **AI context optimization**: Single injection (agent backend increment/user pinned, chat-only bounded tail); fixed `ts/timestamp` increment dead bug (P1-2)
- **AI read binary protection**: NUL byte detection + 128KB truncation + configurable `maxBytes` (P1-3)
- **AI session alive probe unified**: `isSessionAlive` consolidated + `terminal_open` whitelist + `lastSentTimestamps` cleanup (P1-4)
- **ACP fixes**: Session key fix (prevents zombie processes) + `fetch-models` fix + buffer queue + system context (P1-5)
- **MCP `ssh_sudo_execute`**: New sudo execution tool
- **AI progress dedup**: Same tool+args updates in-place, no more chat flooding (P2)
- **AI approval preview**: `_getApprovalPreview` covers open/write/delete/copy/move/rename/mkdir/download (P2)
- **Profile field migration script**: `scripts/migrate-profile-fields.js` (+ `npm run migrate:profiles`) converts legacy flat profile fields (`sshProfile`, `sambaProfile`, …) into `profileData[profileType]`, re-encrypts and writes back; idempotent, supports `--dry-run`, resolves master key from `--master-key` / `YAET_MASTER_KEY` / keytar
- Plugin management refactor: install menu, external plugin after install will be disabled by default, add checksum on plugin
### Fixed
- Master key reset bug: profile will lose secret id after reencrypt


## [7.2.3]
###
- MCP activation: add sudo tools.

## [7.2.2]
###
- MCP activation

## [7.2.1] - 2026-08-30
### Changed
- **Architecture Documentation**: Comprehensive update of all documentation to reflect the 4-layer architecture (Runtime, Plugin, Service, Adapter layers)
- Updated README.md and README.cn.md with architecture diagrams, plugin inventory, and MCP/ACP details
- Rewrote AI-Integration.md to reflect current plugin-based architecture
- Updated AI integration docs with accurate file paths and tool counts (33+ tools)

## [7.2.0] - 2026-08-15
### Added
- **MCP in Production Package**: MCP server source code (`src-protocol/`) now included in the production asar package
- **Docker Terminal Plugin**: External plugin example for Docker container management
- **S3 File Explorer Plugin**: External plugin example for Amazon S3 object storage
- **Serial Terminal Plugin**: Serial port terminal connection for hardware devices (routers, switches, embedded boards)
- **macOS Support**: Fixed macOS-specific issues for cross-platform compatibility
- **ARM64 Ubuntu Support**: Added ARM64 architecture support for Ubuntu builds

### Fixed
- Fixed double session opening issue
- Fixed WebDAV external plugin issues
- Fixed E2E test mock for securityService and runtime connectors

## [7.1.5] - 2026-07-20
### Changed
- MCP server packaging improvements
- E2E test fixes

## [7.1.4] - 2026-08-05
### Fixed
- Opening the same profile twice could spawn a second session ("double session opened")
- macOS build/runtime fixes

## [7.1.3] - 2026-08-02
### Fixed
- macOS fix

## [7.1.2] - 2026-08-02
### Fixed
- macOS fix

## [7.1.1] - 2026-07-11
### Added
- ARM64 Ubuntu builds: the release pipeline now produces `arm64` Linux artifacts

## [7.1.0] - 2026-07-10
### Added
- **External Plugin Self-Managed Dependencies**: External plugins can now declare their own `package.json` with npm dependencies, automatically installed on startup
- **SPICE Remote Desktop Plugin**: External plugin example with self-managed `spice-client` dependency
- **WebDAV File Explorer Plugin**: External plugin example with backend REST API and Web Component frontend
- **First-Launch Plugin Installation**: Dialog offers to install example external plugins on first launch

### Changed
- External plugins that conflict with bundled plugin IDs are skipped for security (external plugins are disabled by default and must be explicitly enabled)
- Plugin manifest schema extended with `frontend.profileFormElement`, `supportedAuthTypes`, `secretTypes`

## [7.0.0] - 2026-06-29
### Added
- **Plugin System Architecture (Phase 2)**: Fully modularized the connection backends. Terminal connections (SSH, Telnet, WinRM, Local) and Remote Desktops (VNC, RDP) are now individual plugins.
- **External Plugin Dependencies**: Enabled external plugins to resolve their own npm dependencies (e.g., using `context.projectRequire` to dynamic-load backend libraries).
- **Dynamic Frontend Loading**: Support loading external plugin frontend components at runtime over IPC, avoiding the need to rebuild the main application.
- Added external plugin examples:
  - **WebDav** for Remote File Explorer.
  - **SPICE** for Remote Desktop.
- Refined automated E2E test suites to test dynamic plugin loading and sandbox environments.

## [6.0.0] - 2026-06-15
### Added
- **Plugin System Architecture (Phase 1)**: Modularized session profiles and UI forms into stand-alone plugin components.
- Introduced separation between bundled plugins (shipped in the app bundle) and external plugins (loaded from `~/.yaet/plugins/<id>`).

## [5.1.0] - 2026-05-28
### Added
- Session context injection into the AI chat
- ConPTY on Windows (`useConpty`), so modern shells work in the local terminal
### Changed
- Hardened the AI provider connection path and added limits on filesystem manipulation from the agent
### Fixed
- E2E mocks now stub `securityService` and the runtime connectors, so tests stop loading native modules (keytar)
### Security
- CodeQL "Insecure randomness" findings fixed

## [5.0.0] - 2026-05-20
### Added
- **AI Security & Permissions**: Added file system manipulation limits and validation for AI operations.
- Enhanced stability and mock configuration in Playwright E2E tests.

## [4.0.3] - 2026-05-15
### Changed
- E2E automation brought up on GitHub Actions: xvfb install, Ubuntu runner, Playwright worker tuning, `workflow_dispatch`, and the matching README section

## [4.0.2] - 2026-05-15
### Fixed
- Profile `initCmd` / `initPath` handling, with a more predictable loading sequence

## [4.0.1] - 2026-05-15
### Fixed
- CSS font rendering
- SCP view restored after the 4.0.0 refactor

## [4.0.0] - 2026-05-01
### Added
- **Draggable Chat Panel**: Floating, resizable UI chat interface for the AI Assistant.
- **AI Thinking Visualization**: Visual display of the AI agent's internal thinking process and steps.
- **Session Context Injection**: Real-time terminal output and session metadata context injected into the AI queries for context-aware assistance.
- **UI/UX Modernization**: Transitioned stylesheets to SCSS, redesigned form fields, animated tab transitions, and improved sidebar responsiveness.

## [3.1.4] - 2026-05-12
### Changed
- Release housekeeping (version bump only)

## [3.1.3] - 2026-05-12
### Changed
- Release housekeeping (version bump only)

## [3.1.2] - 2026-05-12
### Fixed
- Cloning a profile
- File explorer favourite path handling
### Security
- `npm_and_yarn` group bump (10 packages)

## [3.1.1] - 2026-03-14
### Added
- Favourite paths in the file explorer
### Fixed
- Profile menu open/save behaviour
### Security
- `qs` bump

## [3.1.0] - 2026-02-21
### Added
- AI tooling: continuation of the AI chat work started in 3.0.1

## [3.0.1] - 2026-02-21
### Added
- AI chat with its own settings pane and bottom-toolbar components
- README screenshots for Remote Desktop and Commands
### Changed
- Linux packaging (`#144`)

## [3.0.0] - 2026-03-10
### Added
- **AI Assistant Integration**: Support for LLMs via:
  - **Web Mode**: Custom OpenAI-compatible endpoint integration.
  - **ACP Mode**: Agent Client Protocol integration.
- **AI Agent Tools**: Enabled the AI to execute terminal commands, modify files, and perform actions autonomously.
- **Protocol AI Tools**: Built-in toolsets for SSH, Telnet, WinRM, FTP, SFTP/SCP, and SMB connections.

## [2.1.8] - 2026-02-14
### Changed
- Linux packaging (`#144`)

## [2.1.7] - 2026-02-14
### Added
- SSH view: quick "open SCP view" button

## [2.1.6] - 2026-02-01
### Added
- Quick SSH button in the SCP view

## [2.1.5] - 2026-01-22
### Added
- File explorer multi-select actions (`#197`)
### Fixed
- Text editing improvements (`#196`) and minor CSS fixes

## [2.1.3] - 2026-01-22
### Changed
- Release housekeeping (version bump only)

## [2.1.2] - 2025-12-04
### Fixed
- SCP regression fixes
### Security
- Vulnerability fixes, including two CodeQL "Regular expression injection" alerts

## [2.0.2] - 2025-12-04
### Added
- Proxy support for SSH, SCP and Telnet, including through cloud sync (`#184`)
### Fixed
- Removing proxies and secrets
- Front/back synchronisation when proxies or secrets change
- Proxy + auto-update interaction; decryption added on the back end
- Electron builder packaging
- CSS fixes

## [2.0.1] - 2025-11-28
### Added
- Theme setup (`#32`) and i18n groundwork
### Fixed
- VNC copy/paste
- Several minor fixes

## [2.0.0] - 2025-11-15
### Added
- **Secrets Management**: Secure storage for passwords, private keys, and passphrases using the system keychain (Keytar), encrypted with a master key.
- **Cloud Sync**: End-to-end encrypted synchronization of connections, settings, and secrets using personal Git repositories.
- **Proxy Management**: Support for HTTP, SOCKS4, and SOCKS5 authenticated proxies.

## [1.1.3] - 2025-05-09
### Fixed
- xterm: copying a large block then deleting could remove more text than typed (`#167`)
- xterm pty: typing past the defined columns and deleting could delete whole chunks
- Terminal links open in the system browser instead of inside Electron (`#166`)

## [1.1.2] - 2025-03-21
### Fixed
- Auto-updater

## [1.1.1] - 2025-01-21
> Also published as tag `1.1.0` — same commit.

### Added
- SCP: copy the current remote path to the clipboard (`#156`)
- `SECURITY.md`
### Fixed
- Samba: deleting or moving a folder that still contains files (`#158`)
- File manager: uploading files whose names contain invalid characters (`#153`)

## [1.0.1] - 2025-01-19
### Added
- SMB support (`#142`)
- WinRM support (`#146`)
- Telnet support (`#134`)
### Fixed
- File Explorer details pane (`#152`)
- SMB download of files with invalid characters in the name (`#151`)

## [1.0.0] - 2025-07-01
### Added
- **Unified Remote Connection Manager**: Centralized interface for SSH, Telnet, WinRM, and Local Terminal sessions.
- **Remote File Explorer**: Integrated SFTP, SCP, and FTP transfer capabilities.
- **Remote Desktop**: Embedded VNC and RDP remote viewer panels.
- Features including tabs, horizontal/vertical split screens, tag/group navigation, and customizable themes.

## [0.9.0] - 2025-01-12
First public tag, cut just before the repository moved to GitHub (`#64`).

### Added
- Unified connection manager for SSH, Telnet, WinRM and the local terminal
- Tabs with per-tab status, reconnect, and direct connect on double-click (`#129`, `#130`, `#131`)
- Profiles and secrets, including quick-create from the profile dropdown (`#133`, `#55`)