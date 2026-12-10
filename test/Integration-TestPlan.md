# YAET Integration Test Plan (containers)

> Protocol-level cases that run against **real servers in containers** — the layer
> that unit tests cannot reach and e2e only touches through the UI.
> Framework: `node:test` + `test/integration/docker-compose.yml`
> Rules that govern every case here: [`test/README.md`](README.md) · harness internals: [`test/integration/README.md`](integration/README.md)

**These cases are fully automated — only the *trigger* is manual.** Nothing here runs on a
PR, a push or a release tag (rule 7); the trigger is `npm run test:integration:docker` by hand,
or the `Integration Tests (containers, manual)` job via `workflow_dispatch` (that job only lists
on branches that carry `.github/workflows/integration.yml` — it is on `master-2027`, **not** on
the default branch, so a dispatch against `master` returns 404 until the file is cherry-picked).

Total today: **90 cases** (14 SSH · 8 telnet · 51 file explorer · 2 custom command · 1 VNC · 2 RDP · 1 settings
sync · 11 agent stdio), all green in `npm run test:integration:docker`. The file-explorer suite injects the production explorer through
the tools' supported `getExplorer` seam instead of passing manual credentials to the agent surface
(which refuses them with `MANUAL_CREDENTIALS_FORBIDDEN`); it is coverage again, not a red block.
The UI half of the same servers lives in
[`E2E-TestPlan.md`](E2E-TestPlan.md) — that is where "manual" means "a human starts the stack".

```bash
npm run test:integration:docker    # build, wait for health, run every spec
npm run test:integration:host      # same SSH spec against 127.0.0.1:2222 (host node)
npm run test:integration:down      # tear everything down, volumes included

# one suite:
docker compose -f test/integration/docker-compose.yml run --rm --build test \
  node --test test/integration/ssh/ssh.connector.integration.spec.js
```

---

## 1. SSH connector — real OpenSSH (`test/integration/ssh/`)

Grounding: the server answers `ssh -V` with `/OpenSSH_/`, so a fake cannot pass silently.

- [x] Interactive `ls` over a real PTY lists the seeded entries and exits 0
- [x] `mkdir -p` really creates the directory server-side (`test -d` on the server)
- [x] `echo hello >> 1.txt` twice appends (`hello\nhello\n`) and `cat` echoes it back
- [x] `exit 3` reports `exitCode === 3` and leaves the session closed
- [x] A 4–8 KiB fragmented paste (CJK / quotes / tabs) lands **byte-identical** and is never executed (`sha256sum` + `wc -c`, plus "`dd did not count`" absent)
- [x] An unpinned host key is refused (fail-closed); pinning the real key makes it connect
- [x] With no `ctx.knownHostsService` injected, `connect()` throws instead of trusting silently
- [x] `seq 1 20000` truncates in memory with an exact `totalBytes`, and `capture:"disk"` pages the whole output back
- [x] A wrong password is refused by OpenSSH and surfaces as a classified `AUTHENTICATION_FAILED` (not the raw "All configured authentication methods failed")
- [x] A client key generated in-process authenticates via publickey through the shared `/authkeys` volume; removing it must refuse the key
- [x] A pinned-but-different host key is refused as `HOST_KEY_CHANGED`, not as an unknown key, and the store is not rewritten
- [x] `initPath` (`cd` on connect) is sent through the session startup path: `pwd` reports that directory
- [x] `initCmd` runs on connect: a server-side marker file contains its output
- [x] A live PTY resize propagates: `stty size` on the remote goes from the connect-time size to the new one (an unsent window-change keeps the old size and fails)

## 2. Telnet connector — real telnetd + real SOCKS5 (`test/integration/telnet/`)

- [x] Connects and shows the login banner / shell prompt
- [x] Input is echoed by the real PTY and the command runs
- [x] A fragmented 5 KiB paste (CJK / quotes) lands byte-identical and is never executed
- [x] Server-side disconnect emits a **classified** event (`TELNET_CLOSED` vs `TELNET_CONNECTION_ERROR`)
- [x] `>64 KiB` of output is truncated with an exact `totalBytes`
- [x] Connects through a real SOCKS5 server (`runtime/services/socksServer.js`)
- [x] A dead proxy surfaces a readable connection error
- [x] Fails closed when a proxy is requested but `ctx.proxyTunnel` is missing

## 3. Remote file explorer — real SFTP / FTP / SMB (`test/integration/files/`)

The shared suite runs per protocol (sftp 17 · ftp 15 · smb-rw 15), each asserting the **server's**
filesystem through the shared `fe-data` volume. The tools are called with a real `profileId` resolved
from an encrypted `profiles.json`/`secrets.json` under a temp `YAET_HOME` (master key in env) — the
production credential path, not a test-only explorer injection (#307). Two standalone cases plus two
SOCKS5 proxy cases bring the total to 51. FTP's backend `copyFiles` is file-only, so recursive
directory copy is covered for SFTP/SMB and left to the renderer (e2e/manual) for FTP; directory
delete and move are backend-owned everywhere.

- [x] `list` returns seeded files, the hidden file and the empty dir
- [x] `read` returns the seeded bytes
- [x] `write` lands byte-identical on the server filesystem
- [x] `read` returns what `write` wrote
- [x] `mkdir` and `rename` (same dir + across dirs) are visible server-side
- [x] `rename` moves a directory server-side — FTP (its rename concatenates the parent path)
- [x] `delete` removes the file server-side
- [x] `delete` removes an empty directory server-side
- [x] `delete` removes a non-empty directory tree recursively and leaves unrelated siblings byte-identical
- [x] Batch `copy` duplicates multiple files, keeps the sources and adds no unexpected entries
- [x] Recursive directory `copy` preserves the nested tree and bytes, keeps the source — SFTP/SMB only
- [x] Batch `move` transfers files, removes the source entries and leaves siblings untouched
- [x] `move` relocates a directory tree and removes the source — all protocols
- [x] Large reads are capped and report the real total
- [x] Binary reads are flagged, not returned as mojibake
- [x] `stat` reports size and type — SFTP only (FTP/SMB have no stat tool)
- [x] `chmod` applies a safe mode and rejects a world-writable one — SFTP only
- [x] A missing path fails with a readable error
- [x] SFTP explorer dials a real SOCKS5 proxy: the proxy observes `sshd:22` and a read returns the seeded bytes
- [x] An unavailable proxy fails the operation instead of falling back to a direct SSH connection
- [x] A samba read-only share lists but refuses to write, and the file is absent server-side
- [x] `makeExplorer` instantiates a class factory with `new` (permanent guard for the bug that shipped 157 green unit tests and a dead explorer in production)

## 4. Remote desktop bridges — real x11vnc / xrdp (`test/integration/vnc/`, `test/integration/rdp/`)

- [x] VNC: the shipped WebSocket bridge carries a **complete RFB handshake** to a real
      `x11vnc` (ProtocolVersion → security types → SecurityResult → ServerInit with a real
      framebuffer size), and the bridge binds `127.0.0.1` only
- [x] RDP proxy: a destination outside the profile is refused **before** any TCP connection
      (the proxy must not be a pivot) — asserted by the target server never seeing a connection
- [x] RDP proxy: TLS uses the profile host as **SNI** and returns the server's certificate chain

**Known gap:** the two RDP cases run against an in-process fake that answers X.224 and then
upgrades to TLS with a fixture certificate. The stack already ships a real `xrdp` service
(`docker-compose.yml` → `rdp:3389`, `tester`/`tester` over real PAM), so a third case —
proxy → real xrdp, asserting the real self-signed chain and a valid X.224 response — is cheap
and would close the "is our TLS client compatible with xrdp, not just with node:tls" question.
Not done yet; the renderer-side login (ironrdp-wasm) stays e2e-only by construction.

## 5. Settings sync — real Git remote (`test/integration/cloud/`)

Grounding: the remote is a bare repository served by `git-http-backend` over smart
HTTP with Basic auth (`docker-compose.cloud.yml`), and the spec inspects the pushed
commit with a real `git clone`. Two isolated `YAET_HOME` directories run in separate
processes because `APP_CONFIG_PATH` is fixed at require time.

- [x] Upload from an isolated `YAET_HOME`: encrypted `settings.json`, `profiles.json` and `secrets.json` reach the remote and are committed (`Sync JSON files`)
- [x] The remote commit contains exactly the selected files, byte-identical to the upload, and `secrets.json` is ciphertext (the plaintext password is absent)
- [x] Download into a **second, clean** `YAET_HOME`: every file is restored byte-identically and decrypts to the original fixture
- [x] A wrong password fails the sync and the error is masked (the password never appears in the response)

Form validation and the native save dialog stay in E2E/manual ([`TestPlanManual.md`](../TestPlanManual.md) §7).

## 6. Agent-facing MCP/ACP stdio (`test/integration/protocol/`)

Grounding: the adapters run as real child processes
(`node back/src/adapter/cli/index.js mcp|acp`), JSON-RPC goes over stdin/stdout,
and every case asserts both the stdout response and the audit file under an
isolated `YAET_HOME` (encrypted profile/secret fixtures, `YAET_AUDIT_LOG_PATH`).
The `mcp.spec.js` / `acp.spec.js` unit suites call `handleRequest()` directly and
cannot see the process boundary.

- [x] MCP `initialize` returns `protocolVersion` and `serverInfo`
- [x] MCP allowed tool (`yaet_profiles`): ok response + exactly `ingress → decision(allow) → result`, one requestId, `caller: "mcp"`
- [x] MCP dangerous command (`local_execute` + `rm -rf …`): `POLICY_DENIED`, `policyId: "deny-exec-dangerous-command"`, exactly 2 audit lines (no result)
- [x] MCP unknown tool: `-32602` + `ingress → result(UNKNOWN_TOOL)`
- [x] MCP malformed line: `-32700` (id null) + one ingress with `args.parseError`, and the server still answers the next request
- [x] ACP `initialize` returns `protocolVersion`, tools and sessions capabilities, `serverInfo`
- [x] ACP allowed tool: ok response + 3 audit lines with `caller: "acp"`
- [x] ACP dangerous command: denied with 2 audit lines and the deny policy id
- [x] ACP unknown tool: `-32602` + `ingress → result(UNKNOWN_TOOL)`
- [x] ACP malformed line: `-32700` (id null) + one ingress, server keeps serving
- [x] ACP `session/prompt`: runs non-session tools with `{prompt, sessionId, model}`, never calls the `PROMPT_EXCLUDED_TOOLS` session tools, and audits `yaet_profiles` as a full 3-line chain

## 7. Custom command launching (`test/integration/ops/`)

A "custom command" profile (e.g. launching RealVNC) is executed by
`createCustomProcessOps`: the program is validated, then spawned through a
shell. These cases exercise the real spawn, not a mock.

- [x] A custom command runs, its filesystem side effect lands, and its stdout reaches the log
- [x] A command whose program does not exist is refused before spawning

## 8. Cross-cutting invariants (must hold for every suite)

- [x] The test container mounts the repo read-only: `touch /src/x` → `Read-only file system`
- [x] `YAET_HOME=/tmp/yaet` and `/tmp` is tmpfs — the real `~/.yaet` is unreachable (`mtime` unchanged after a full run)
- [x] No secrets in the tree: fixed throw-away accounts only (`tester`/`tester`)
- [x] Listeners opened by code under test bind `127.0.0.1` only (guarded by `plugins/vnc-remote-desktop/backend/vnc.connector.binding.spec.js`, unit layer)
- [x] Every case has been mutation-verified: break the implementation → red → restore → identical `sha256` → green
- [x] Teardown leaves zero containers and zero volumes (`test:integration:down`)

---

## Planned / tracked elsewhere

| Item | Where | State |
|---|---|---|
| Agent-facing MCP/ACP stdio path: schema + policy decision + three-point audit | #287 | **done** — 11 cases in `test/integration/protocol/agentStdio.integration.spec.js` (§6) |
| VNC via x11vnc container, RDP via xrdp container | #285 | **done, both halves** — integration (§4) + e2e `_17_remote_desktop.spec.ts`, which is env-gated so CI stays green without the stack |
| SSH tab e2e against the containerised sshd | #284 | queued — same shape as `_17`: start the integration `sshd`, drive the terminal tab, gate on a flag |
| Manual-trigger CI job (`workflow_dispatch`) | #286 | implemented (`integration.yml`, on `master-2027`); **the file is not on the default branch**, so dispatching against `master` 404s until it is cherry-picked there (same trick already applied to `e2e.yml`) |
| Host-mode runs for the telnet / file-explorer suites | — | not started (only SSH has `:host`) |
| WinRM / serial / docker terminal connectors | — | no harness yet (need a real WinRM listener, a serial loopback, a docker socket) |
| S3 / WebDAV explorers | — | need MinIO / a WebDAV server in the compose stack |

## Untested / Blocked Items

Items that cannot be automated here with reasonable effort, listed for awareness:

| Area | Item | Reason |
|---|---|---|
| SPICE desktop | End-to-end connect | `spice-remote-desktop` is an `ext-plugins-example` POC, not a shipped plugin; needs a qemu-spice server plus a guest image. Out of scope by decision |
| RDP desktop | NLA (CredSSP) session | xrdp 0.9.21 implements TLS, not NLA; the container logs in with real PAM credentials over TLS, IronRDP negotiates. Full NLA would need a different server |
| VNC desktop | Canvas pixels | Renderer-only (noVNC); covered by e2e `_17_remote_desktop.spec.ts` against the same container (gated: `YAET_E2E_DESKTOP_CONTAINERS=1`) |
| SSH | Jumper / multi-hop chains | Needs two chained sshd containers and a second host key; cheap to add later, no production driver yet |
| SSH | Keyboard-interactive / 2FA prompts | Requires a PAM module; no real deployment uses it today |
| File explorer | SMB `chmod` / `stat` semantics | The tool surface does not expose them for SMB; asserting them would test a path that does not ship |
| File explorer | FTP over TLS (FTPS) | Image ships plain FTP only; FTPS would need certificates and would not add coverage for the adapter logic |
| All | IPv6 targets | Compose networks here are IPv4; the connectors do not special-case IPv6 |
| All | Windows-only paths (`mstsc`, WinRM local) | No Windows host in the matrix; those branches stay covered by unit tests only |