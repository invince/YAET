# Milestones

Major versions answer three questions only: **what the product is after this
release, why this step had to happen, and what it cost.** Every individual
change, fix and test is in [CHANGELOG.md](CHANGELOG.md) — this file does not
repeat it.

> Test for a major: one class of capability or one architectural property
> reaches a state that cannot be rolled back. Enhancements stay minor.

| Version | Theme | Span |
| --- | --- | --- |
| v1 | The **<u>remote connection</u>** console | 2025-01 → 2025-05 |
| v2 | **<u>Secrets</u>**, **<u>cloud sync</u>**, **<u>proxies</u>** | 2025-11 → 2026-02 |
| v3 | **<u>Built-in AI</u>** | 2026-02 → 2026-05 |
| v4 | **<u>AI interaction</u>** lands, **<u>E2E</u>** reaches CI | 2026-05 |
| v5 | First **<u>AI security review</u>** | 2026-05 |
| v6 | **<u>Plugins</u>**, Phase 1 | 2026-05 |
| v7 | **<u>Plugins</u>**, Phase 2 + **<u>MCP/ACP</u>** protocol surface | 2026-06 → 2026-12 |
| v8 | **<u>Backend re-architecture</u>** + real **<u>integration tests</u>** | 2026-12 → |

---

## v1 · The remote connection console

`0.9.0` (2025-01-12) → `1.1.3` (2025-05-09)

**A <u>terminal manager</u> good enough to use every day.**

- One connection manager: SSH / Telnet / WinRM / local terminal, with tabs,
  horizontal and vertical splits, tag/group navigation and themes.
- Remote files: SFTP / SCP / FTP explorer. Remote desktop: embedded VNC and RDP
  panels.
- 1.0.1 added SMB and WinRM/Telnet; 1.1.x cleared the bugs only real use finds —
  xterm deleting more text than was typed after a large paste, SCP regressions,
  Samba deleting a folder that still contained files.

Cost: no notion of a credential — a connection *was* a plain-text form. And every
capability was another branch in the host app, which became the debt v6 paid.

## v2 · Secrets, cloud sync, proxies

`2.0.0` (2025-11-26) → `2.1.8` (2026-02-14)

**From "a tool on this machine" to a private tool that <u>travels with you and
never stores your keys</u>.**

- Secrets: passwords, private keys and passphrases go into the system keychain
  (Keytar), encrypted under a master key.
- Cloud sync: connections, settings and secrets sync end-to-end encrypted
  through a personal Git repository.
- Proxies: HTTP / SOCKS4 / SOCKS5 with authentication, usable by SSH, SCP and
  Telnet — including through cloud sync.

Cost: the privacy model is fixed from here on — the server cannot read anything,
the master key never leaves the client. Every later feature has to fit inside
that constraint first.

## v3 · Built-in AI

`3.0.0` (2026-02-14) → `3.1.4` (2026-05-12)

**The first release where an <u>agent could actually act</u>.**

- AI Assistant on two paths: Web mode (custom OpenAI-compatible endpoint) and
  ACP mode (Agent Client Protocol).
- Agent tools: run terminal commands, modify files, drive multi-step work on its
  own.
- Protocol toolsets: one each for SSH, Telnet, WinRM, FTP, SFTP/SCP and SMB.

Cost: permissions became a real problem in this release. v5 exists because of it.

## v4 · AI interaction lands, E2E reaches CI

`4.0.0` (2026-05-14) → `4.0.3` (2026-05-15)

**AI went from "a command in a side panel" to <u>"an assistant at your elbow"</u>, and
regression testing left <u>the developer's desktop</u>.**

- 4.0.0: a draggable, resizable floating chat panel; visible thinking steps;
  session context injection (terminal output and metadata into the prompt); a
  full SCSS rework of the UI.
- 4.0.3: E2E on GitHub Actions (xvfb, Playwright worker tuning,
  `workflow_dispatch`).

Payoff: from here every release carries multiple rounds of AI review — review is
only worth anything when regressions are machine-verifiable.

## v5 · First AI security review

`5.0.0` (2026-05-23) → `5.1.0` (2026-05-28)

**The first design pass that treats <u>the agent as the threat</u>.**

- 5.0.0 AI Security & Permissions: limits and validation on filesystem
  manipulation from the agent.
- 5.1.0: hardened the AI provider connection path, further limits on agent FS
  operations, CodeQL "insecure randomness" fixed, ConPTY on Windows.

Cost: the limits were point fixes, not a policy layer — v8's execution lifecycle
is where they finally belong.

## v6 · Plugins, Phase 1

`6.0.0` (2026-05-29)

**Adding a <u>connection type</u> no longer means editing the main app.**

- Session profiles and their UI forms became stand-alone plugin components.
- Bundled plugins (shipped in the bundle) were separated from external ones
  (`~/.yaet/plugins/<id>`).

Left over: only configuration and forms were plugins; the connection backends
were still in the host. v7 finished the job.

## v7 · Plugins, Phase 2 + MCP/ACP protocol surface

`7.0.0` (2026-06-27) → `7.9.0` (2026-12-02)

**From a GUI application to <u>infrastructure other agents can drive</u>**, with
**<u>MCP</u>** and **<u>ACP</u>** as its public surface.

- 7.0.0, backends become plugins: terminals (SSH/Telnet/WinRM/Local) and remote
  desktops (VNC/RDP) are individual plugins; external plugins resolve their own
  npm dependencies (`context.projectRequire`) and load frontend components at
  runtime without a rebuild; WebDAV and SPICE shipped as examples.
- 7.4.x, headless: `doctor` / `masterkey` / `cloud` CLI, `known-hosts
  probe|pin`, one-line installers, MCP on Windows — the app can live on a server
  or in a container with no GUI.
- 7.5.0, network: SSH tunnels (local / remote / dynamic SOCKS5) as first-class
  objects, per-inbound-connection approval on public `-R` binds (fail-closed on
  deny or timeout), jump hosts, command palette, in-terminal search, known-host
  approval.
- 7.9.0, protocol surface: MCP and ACP share the same 21 tools (`yaet_profiles`,
  the `scp_*` file contract, `exec_detach/read/kill`, PTY `session_*`,
  `yaet_known_hosts`), SSH connection pooling, structured error codes,
  protocol-level output caps.

Cost: capability now spans four entry points — GUI, CLI, MCP, ACP — and each had
grown its own permission logic. That is exactly what v8 re-architected.

## v8 · Backend re-architecture + real integration tests

`8.0.0` (2026-12-03) → current

**The <u>agent execution path</u> becomes first-class: <u>auditable</u>, <u>interruptible</u>,
<u>rate-limited</u>.**

- 8.0.0: a packaged `--acp` entry point (equal to `--mcp`, real Node re-exec);
  bounded output capture plus disk spill and `exec_read` paging (200 MB of output
  no longer kills the server); Angular 22; tunnel tools removed from MCP/ACP so
  an agent cannot open a public port on its own.
- Unreleased, one execution lifecycle: `runtime/execution/` is the only entry —
  policy → approval → audit as `ingress → decision → result`, one approval queue,
  fail-closed when no UI is attached, the queue is full, or the request times
  out; policy and audit are no longer written per adapter.
- External plugin backends run out of process, on a frozen context rather than a
  copy of the host.
- Integration tests moved to real protocols in real containers: real sshd / VNC /
  RDP / Telnet under Docker (`test/integration/docker-compose.*`), file-tree
  copy/move/delete and SFTP over a real SOCKS5 proxy against real profiles.

Cost: BREAKING — the agent surface no longer accepts manually supplied
credentials (`ssh_execute` and friends take `profileId` / `profileName` only),
so an external MCP client must be pointed at a profile.

---

## Adding the next major

1. Say in one sentence what the product is afterwards, and that the old
   architecture cannot come back. Otherwise it is a minor.
2. Add a section here (theme, span, 3–5 capabilities, cost) and a row in the
   table.
3. Individual changes go to `CHANGELOG.md` only — no PRs, no fix items here.
