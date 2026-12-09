# Milestones

Major versions answer three questions only: **what the product is after this
release, why this step had to happen, and what it cost.** Every individual
change, fix and test is in [CHANGELOG.md](CHANGELOG.md) — this file does not
repeat it.

> Test for a major: one class of capability or one architectural property
> reaches a state that cannot be rolled back. Enhancements stay minor.

| Version | Theme | Span |
| --- | --- | --- |
| v1 | The remote connection console | 2025-01 → 2025-05 |
| v2 | Secrets, cloud sync, proxies | 2025-11 → 2026-02 |
| v3 | Built-in AI | 2026-02 → 2026-05 |
| v4 | AI interaction lands, E2E reaches CI | 2026-05 |
| v5 | First AI security review | 2026-05 |
| v6 | Plugins, Phase 1 | 2026-05 |
| v7 | Plugins, Phase 2 + MCP/ACP protocol surface | 2026-06 → 2026-12 |
| v8 | Backend re-architecture, plugin isolation, real integration tests | 2026-12 |

---

## v1 · The remote connection console

`0.9.0` (2025-01-12) → `1.1.3` (2025-05-09)

**A <u>terminal manager</u> good enough to use every day.**

- **<u>One connection manager</u>**: SSH / Telnet / WinRM / local terminal, with
  **<u>tabs and horizontal/vertical splits</u>**, tag/group navigation and themes.
- **<u>Remote file explorer</u>**: SFTP / SCP / FTP. **<u>Remote desktop</u>**: embedded
  VNC and RDP panels.
- 1.0.1 added SMB and WinRM/Telnet; 1.1.x cleared the bugs only real use finds —
  xterm deleting more text than was typed after a large paste, SCP regressions,
  Samba deleting a folder that still contained files.

Cost: no notion of a credential — a connection *was* a plain-text form. And every
capability was another branch in the host app, which became the debt v6 paid.

## v2 · Secrets, cloud sync, proxies

`2.0.0` (2025-11-26) → `2.1.8` (2026-02-14)

**From "a tool on this machine" to a private tool that <u>travels with you and
never stores your keys</u>.**

- **<u>Secrets</u>**: passwords, private keys and passphrases go into the
  **<u>system keychain</u>** (Keytar), encrypted under a **<u>master key</u>**.
- **<u>Cloud sync</u>**: connections, settings and secrets sync
  **<u>end-to-end encrypted</u>** through a personal Git repository.
- **<u>Proxies</u>**: HTTP / SOCKS4 / SOCKS5 with authentication, usable by SSH, SCP
  and Telnet — including through cloud sync.

Cost: the privacy model is fixed from here on — the server cannot read anything,
the master key never leaves the client. Every later feature has to fit inside
that constraint first.

## v3 · Built-in AI

`3.0.0` (2026-02-14) → `3.1.4` (2026-05-12)

**The first release where an <u>agent could actually act</u>.**

- **<u>AI Assistant</u>** on two paths: **<u>Web mode</u>** (custom OpenAI-compatible
  endpoint) and **<u>ACP mode</u>** (Agent Client Protocol).
- **<u>Agent tools</u>**: run terminal commands, modify files, drive multi-step work
  on its own.
- **<u>Protocol toolsets</u>**: one each for SSH, Telnet, WinRM, FTP, SFTP/SCP and SMB.

Cost: permissions became a real problem in this release. v5 exists because of it.

## v4 · AI interaction lands, E2E reaches CI

`4.0.0` (2026-05-14) → `4.0.3` (2026-05-15)

**AI went from "a command in a side panel" to <u>"an assistant at your elbow"</u>, and
regression testing left <u>the developer's desktop</u>.**

- 4.0.0: a **<u>draggable floating chat panel</u>**; **<u>visible thinking steps</u>**;
  **<u>session context injection</u>** (terminal output and metadata into the
  prompt); a full SCSS rework of the UI.
- 4.0.3: **<u>E2E on GitHub Actions</u>** (xvfb, Playwright worker tuning,
  `workflow_dispatch`).

Payoff: from here every release carries multiple rounds of AI review — review is
only worth anything when regressions are machine-verifiable.

## v5 · First AI security review

`5.0.0` (2026-05-23) → `5.1.0` (2026-05-28)

**The first design pass that treats <u>the agent as the threat</u>.**

- 5.0.0 **<u>AI Security & Permissions</u>**: limits and validation on filesystem
  manipulation from the agent.
- 5.1.0: hardened the AI provider connection path, **<u>further limits on agent FS
  operations</u>**, CodeQL "insecure randomness" fixed, ConPTY on Windows.

Cost: the limits were point fixes, not a policy layer — v8's execution lifecycle
is where they finally belong.

## v6 · Plugins, Phase 1

`6.0.0` (2026-05-29)

**Adding a <u>connection type</u> no longer means editing the main app.**

- **<u>Session profiles and their UI forms</u>** became stand-alone plugin components.
- **<u>Bundled</u>** plugins (shipped in the bundle) were separated from
  **<u>external</u>** ones (`~/.yaet/plugins/<id>`).

Left over: only configuration and forms were plugins; the connection backends
were still in the host. v7 finished the job.

## v7 · Plugins, Phase 2 + MCP/ACP protocol surface

`7.0.0` (2026-06-27) → `7.9.0` (2026-12-02)

**From a GUI application to <u>infrastructure other agents can drive</u>**, with
**<u>MCP</u>** and **<u>ACP</u>** as its public surface.

- 7.0.0, **<u>backends become plugins</u>**: terminals (SSH/Telnet/WinRM/Local) and
  remote desktops (VNC/RDP) are individual plugins; external plugins
  **<u>resolve their own npm dependencies</u>** (`context.projectRequire`) and
  **<u>load frontend components at runtime</u>** without a rebuild; WebDAV and SPICE
  shipped as examples.
- 7.4.x, **<u>headless</u>**: `doctor` / `masterkey` / `cloud` CLI, `known-hosts
  probe|pin`, one-line installers, **<u>MCP on Windows</u>** — the app can live on a
  server or in a container with no GUI.
- 7.5.0, network: **<u>SSH tunnels</u>** (local / remote / dynamic SOCKS5) as
  first-class objects, **<u>per-inbound-connection approval</u>** on public `-R`
  binds (fail-closed on deny or timeout), jump hosts, command palette,
  in-terminal search, known-host approval.
- 7.9.0, **<u>protocol surface</u>**: **<u>MCP and ACP share the same 21 tools</u>**
  (`yaet_profiles`, the `scp_*` file contract, `exec_detach/read/kill`, PTY
  `session_*`, `yaet_known_hosts`), SSH connection pooling, structured error
  codes, protocol-level output caps.

Cost: capability now spans four entry points — GUI, CLI, MCP, ACP — and each had
grown its own permission logic. That is exactly what v8 re-architected.

## v8 · Backend re-architecture + real integration tests

`8.0.0` (2026-12-03) → `8.1.0` (2026-12-09)

**The <u>agent execution path</u> becomes first-class: <u>auditable</u>, <u>interruptible</u>,
<u>rate-limited</u> — and <u>every plugin backend is its own process</u>.**

- 8.0.0: a packaged **<u>`--acp` entry point</u>** (equal to `--mcp`, real Node
  re-exec); **<u>bounded output capture</u>** plus disk spill and `exec_read` paging
  (200 MB of output no longer kills the server); Angular 22; **<u>tunnel tools
  removed from MCP/ACP</u>** so an agent cannot open a public port on its own.
- 8.1.0, **<u>one execution lifecycle</u>**: `runtime/execution/` is the only
  entry — **<u>policy → approval → audit</u>** as `ingress → decision → result`,
  **<u>one approval queue</u>**, **<u>fail-closed</u>** when no UI is attached, the
  queue is full, or the request times out; policy and audit are no longer
  written per adapter.
- 8.1.0, **<u>plugin isolation</u>**: every bundled backend — terminal, file
  explorer, remote desktop — runs **<u>out of process</u>** on a frozen context,
  **<u>starts on first need</u>** (zero children after boot, one child per
  plugin, concurrent needs share one fork), **<u>is reaped when fully idle</u>**
  and forked again on the next need with no state replayed. There is no in-process
  fallback left to fall back to.
- 8.1.0, **<u>the cost is measured, not guessed</u>**: a startup baseline check
  asserts every declared channel is really registered by the child,
  `bench:plugin-runtime` gates throughput/frame/reconnect against a committed
  baseline, and the docs carry the RSS/PSS numbers for 0, 10 and reaped children
  (≈245 MB PSS resident, 0 after reap).
- Integration tests moved to **<u>real protocols in real containers</u>**:
  **<u>real sshd / VNC / RDP / Telnet under Docker</u>**
  (`test/integration/docker-compose.*`), file-tree copy/move/delete and SFTP over
  a real SOCKS5 proxy against real profiles.

Cost: BREAKING — the agent surface no longer accepts manually supplied
credentials (`ssh_execute` and friends take `profileId` / `profileName` only),
so an external MCP client must be pointed at a profile. Isolation is paid for in
memory and start-up: a plugin call crosses a process boundary (~4.6 ms per MiB
of terminal output, +0.3 ms per frame, ~60–80 ms cold fork) and the bundled set
is ≈245 MB PSS while running — which is why idle reaping exists.

---

## Adding the next major

1. Say in one sentence what the product is afterwards, and that the old
   architecture cannot come back. Otherwise it is a minor.
2. Add a section here (theme, span, 3–5 capabilities, cost) and a row in the
   table.
3. Individual changes go to `CHANGELOG.md` only — no PRs, no fix items here.
