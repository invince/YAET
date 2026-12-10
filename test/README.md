# Tests

Three layers, three very different contracts. Pick the layer before writing a line of code.

Case inventories: [`Integration-TestPlan.md`](Integration-TestPlan.md) · [`E2E-TestPlan.md`](E2E-TestPlan.md).

| Layer | Where | Runner | Runs when | Talks to |
|---|---|---|---|---|
| **Unit** | next to the code (`*.spec.js`) | `npm run test:main` (node:test) + `npm test` (Karma) | every build / PR | fakes are allowed |
| **Integration** | `test/integration/` | `npm run test:integration:docker` / `:host` | **manual trigger** (the cases themselves are automated) — by hand, and around a large refactor | **real servers in containers** |
| **E2E** | `test/e2e/` | `npm run test:e2e` (Playwright + Electron) | **every push / PR to `master`**, plus `workflow_dispatch`; never part of `test:main` | the real app, an isolated `userData` |

```
test/
├── E2E-TestPlan.md             case inventory (e2e)
├── Integration-TestPlan.md     case inventory (integration)
├── e2e/                        Playwright + Electron (UI, IPC, real PTY smoke)
│                               `_17_remote_desktop` needs the container stack →
│                               skipped unless YAET_E2E_DESKTOP_CONTAINERS=1
└── integration/
    ├── README.md               this file's companion: the harness internals + pitfalls
    ├── docker-compose.yml      sshd · ftp · samba · telnetd · vnc · rdp · test
    ├── docker-compose.host.yml overlay for host-mode runs (publishes 127.0.0.1:2222)
    ├── docker-compose.e2e.yml  overlay publishing vnc 15900 / rdp 13389 for the e2e suite
    ├── docker/                 service images (sshd, ftp, samba, telnetd, x11vnc, xrdp) + runner
    ├── ssh/                    ssh connector: PTY, known_hosts, paste, paging, auth
    ├── telnet/                 telnet connector: PTY, disconnect classes, SOCKS5 path
    ├── files/                  SFTP / FTP / SMB behind the scp_* and built-in tools
    ├── vnc/                    VNC bridge: full RFB handshake against real x11vnc
    └── rdp/                    RDP proxy: pre-connect whitelist, TLS SNI, cert chain
```

---

## Integration rules (the ones that actually bite)

### 1. The other side must be real

Run against **a real server in a container** — OpenSSH, ProFTPD, Samba, telnetd, x11vnc, xrdp. Never hand-write the protocol server: the same library's `ssh2.Server` and `ssh2.Client` only prove that *ssh2 agrees with itself*, and SMB/FTP cannot be hand-written at all.

An in-process harness is allowed **only** for what a real server is bad at: half-open sockets, host-key rotation mid-run, timeouts, huge outputs. Never as a substitute for interop.

### 2. No green paint

Forbidden in `test/integration/**`:

- `test.skip` / `describe.skip` / early `return` to dodge a case
- `assert.ok(true)` or any assertion that cannot fail
- `FakeClient`, `require.cache` swaps, injected stub connectors
- asserting only on the tool's return value

### 3. Assert the server's side effect, not the client's opinion

Every mutation must be verified **on the server**: write through the tool, then read the shared `fe-data` volume (`/data`) or the server's own filesystem and compare bytes. "It returned `ok:true`" proves nothing — the bug that motivated this suite (`createExplorer` invoked without `new`) returned nothing at all and 157 unit tests stayed green.

### 4. Mutation verification is part of done

For every new case:

```bash
cp <file> /tmp/<file>.baseline          # keep the exact bytes
# break the implementation on purpose   → the case MUST go red
cp /tmp/<file>.baseline <file>          # restore
sha256sum <file> /tmp/<file>.baseline   # must be identical
```

Re-run green afterwards. A test that stays green when the code under it is deliberately broken is a liability, not coverage.

### 5. Isolation: the repo and your real data are read-only

The test container mounts the repo **read-only** (`../..:/src:ro`), `/tmp` is tmpfs and `YAET_HOME=/tmp/yaet`, so:

```bash
docker compose -f test/integration/docker-compose.yml run --rm test touch /src/x
# touch: cannot touch '/src/x': Read-only file system
```

Never touch `~/.yaet`. If a test needs state, it writes under `/tmp` only.

### 6. Bind to loopback

Any listener the code under test opens must be pinned to `127.0.0.1`. `new WebSocket.Server({ port })` binds `0.0.0.0` and hands the LAN an unauthenticated pipe (that is exactly the VNC bug this suite now guards: `vnc.connector.binding.spec.js`). Assert the bound address, not the intent.

### 7. Manual *trigger*, automated cases — and serial

- Integration tests are **not** part of `npm test`, `npm run test:main`, or PR CI. They need Docker and minutes, not seconds. A **release tag** does run them: `build.yml` calls `integration.yml` before publishing (the owner asked for that), and the nightly beta workflow can do the same.
- All suites share one compose project (`yaet-integration`) and the `fe-data` volume. **Run one at a time.** Two concurrent runs corrupt each other (`READ_FAILED ... Unexpected end event`, or a service rebuilt without its published port).
- Always finish with `npm run test:integration:down` and check the residue is zero:

```bash
docker ps -a --filter name=yaet-integration -q | wc -l    # 0
docker volume ls --filter name=yaet-integration -q | wc -l # 0
```

### 8. The runner image owns the dependencies, not the checkout

The repo is mounted read-only and a **CI checkout has no `node_modules` at all**. The runner
image therefore installs the production dependency tree from `package.json` +
`package-lock.json` and exposes it through `NODE_PATH=/deps/node_modules`. Do not hand-list a
subset: the specs pull `crypto-js`, `lodash` and the three explorer libraries transitively, and
a missing one only fails where `node_modules` is absent — a developer machine passes because
its own `node_modules` is mounted at `/src`.

Reproduce the CI condition locally before trusting a green run:

```bash
mkdir -p /tmp/empty-nm
docker compose -f test/integration/docker-compose.yml run --rm \
  -v /tmp/empty-nm:/src/node_modules:ro --entrypoint node test \
  --test test/integration/files/fileExplorer.integration.spec.js
```

### 8b. Rebuild the test image when the harness changes

The runner image bakes the spec paths in its `CMD`. After editing `test/integration/docker/test.Dockerfile` or moving a spec, rebuild — otherwise the container runs a stale list and reports `Could not find '…'`:

```bash
npm run test:integration:docker          # already passes --build to `run`
docker compose -f test/integration/docker-compose.yml build test   # manual equivalent
```

### 9. Test credentials are test credentials

Fixed throw-away accounts live in the compose file (`tester`/`tester`) and in the image's entrypoint. Never a real secret, never a profile from `~/.yaet`.

> **Redaction trap:** a secret-redacting tool layer silently rewrites values that look like credentials to the literal string `***`. It has already broken this harness twice (once in `docker-compose*.yml`, once inside a `package.json` script) and the symptom is a plain `All configured authentication methods failed`, not an obvious error. After writing any file that contains a password, verify the bytes:
>
> ```bash
> python3 - <<'PY'
> import sys; s=open('test/integration/docker-compose.yml').read()
> print([l for l in s.split('\n') if 'PASSWORD' in l])
> print('placeholder present:', '***' in s)
> PY
> ```

### 10. Naming and location

- `test/integration/<protocol-or-area>/<subject>.integration.spec.js`
- One `describe` per protocol, one `it` per behaviour; case names say **what is being proven**, not which function is called.
- Known protocol quirks (FTP passive ports, SMB path separators and share-relative paths) belong in a comment at the top of the spec, so the next reader does not "fix" them.

---

## Running

```bash
# containers (real sshd / ftp / samba / telnetd)
npm run test:integration:docker     # build + wait for health + run every spec
npm run test:integration:down       # tear down, volumes included

# host node against the same spec (sshd only, published on 127.0.0.1:2222)
npm run test:integration:host

# a single suite / a single case
docker compose -f test/integration/docker-compose.yml run --rm --build test \
  node --test test/integration/ssh/ssh.connector.integration.spec.js
```

> **Never run `node --test` with no arguments inside this repo.** Default discovery walks
> `test/**`, picks up the Playwright specs (`test/e2e/*.spec.ts`) and dies with
> `ERR_MODULE_NOT_FOUND ... '/src/test/e2e/fixtures'` — a red that has nothing to do with the
> integration layer. Always name the spec, or use the image CMD (it carries the explicit list).

CI: manual `workflow_dispatch` only (#286) — nothing here runs on a PR. The job only appears
on refs that carry `.github/workflows/integration.yml`, which today is `master-2027` and **not**
the default branch: dispatching against `master` answers `404 Not Found` (not a token problem).
Cherry-pick just the workflow file to the default branch and dispatch with `ref=<feature branch>`
— the same arrangement `e2e.yml` already uses.

---

## E2E rules (short version)

- Every test gets a fresh `userData` (`YAET_HOME=<tmp>`) and a mocked keychain (`electronMain.e2e.js`) — no real credentials, no real `~/.yaet`.
- Prefer observable UI state over screenshots; screenshot diffing is flaky in Electron.
- A failure path is not coverage: for every "connects" case there must be a case that proves the error surfaces (`ERROR:` toast) instead of a silent blank pane.
- **A UI case that needs a real server must be gated**, or CI is red forever and the real failure
  beside it is invisible: `test.skip(!process.env.<FLAG>, '…')` at file scope, with the exact
  compose command in the file header. Verify the gate: no flag → `skipped`; flag on without the
  stack → `failed` (proves it hides the missing stack, not a broken bridge).
- `_17_remote_desktop` is that case today (#285, VNC via x11vnc / RDP via xrdp, gated on
  `YAET_E2E_DESKTOP_CONTAINERS`). The SSH-tab equivalent is still queued (#284).
- **A startup-time assertion needs a delivery path that cannot be lost.** A `webContents.send`
  fired once at `did-finish-load` is dropped when the renderer's listener is not registered yet
  (Angular services are lazy), which is exactly how 9.4 stayed red for 22 CI runs while passing
  locally. Retain the payload in main and let the renderer pull it *after the boot load settles*;
  verify by disabling the push and re-running (the case must still pass).

---

## Checking the harness itself

When you change wiring between `host`, `plugins` and `runtime`, prove the test can fail:

```bash
# 1. break it
# 2. the case MUST go red (paste the failing output into the PR/issue)
# 3. restore, sha256-compare, re-run green
```

`pluginHost.realplugins.spec.js` (unit layer) and the mutation table in the #281/#282/#283 close-out comments are the reference examples.
