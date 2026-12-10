# Integration harness — a real server in docker, not a fake one

Issue #281. These tests exist because unit tests with a stubbed transport cannot
catch the failures that actually happen in the field: a refused credential that
arrives as an unclassified error, a truncated tool output that cannot be paged
back, a host key that silently changed, a paste that gets executed instead of
buffered. So the rule of this harness is: **the other end of the socket is a real
OpenSSH (and ProFTPD / Samba) speaking its real wire protocol.**

Forbidden here, and the reason: `test.skip`, `assert.ok(true)`, a `FakeClient`,
swapping `ssh2` in `require.cache`, or any hand-written SSH server would all let a
green suite mean nothing.

## Layout

| File | Role |
| --- | --- |
| `test/integration/docker-compose.yml` | base stack: `sshd`, `ftp`, `samba`, `telnetd`, `vnc`, `rdp`, `test`; named volumes `ssh-keys`, `ssh-authkeys`, `fe-data` |
| `test/integration/docker-compose.e2e.yml` | overlay for the manual desktop e2e: publishes `vnc` 15900, `rdp` 13389 and `sshd` 2222 on loopback |
| `test/integration/docker-compose.host.yml` | overlay for `test:integration:host`: publishes `127.0.0.1:2222:22` and swaps the two SSH volumes for bind mounts |
| `test/integration/docker-compose.cloud.yml` | overlay for the settings-sync suite: adds a disposable Git remote (`git-remote`, smart HTTP + Basic auth) and its test env |
| `test/integration/docker/sshd.Dockerfile` | `alpine:3.20` + `openssh` (OpenSSH 9.7p1). One user: `tester`, uid 1000 |
| `test/integration/docker/sshd-entrypoint.sh` | generates the ed25519 host key once into `/keys`, writes `sshd_config.integration` at start-up, then `exec /usr/sbin/sshd -D -e` |
| `test/integration/docker/test.Dockerfile` | `node:22-slim` + git + `ssh2@1.17.0` installed in `/deps`, `NODE_PATH=/deps/node_modules`; CMD runs every integration spec (`ssh/`, `telnet/`, `files/`, `vnc/`, `rdp/`, `cloud/`, `protocol/`) |
| `test/integration/docker/git.Dockerfile`, `git-entrypoint.sh`, `git-http-server.js` | the disposable Git remote: a bare repo served by `git-http-backend` behind a Basic-auth CGI front end |
| `test/integration/docker/{ftp,samba}.Dockerfile`, `*-entrypoint.sh` | the file-explorer side of the same stack (SFTP/FTP/SMB) |
| `test/integration/vnc/vnc.desktop.integration.spec.js` | VNC suite: a full RFB handshake through the shipped WebSocket bridge to real x11vnc |
| `test/integration/rdp/rdp.proxy.integration.spec.js` | RDP suite: destination whitelist is enforced before TCP, TLS uses the profile host as SNI |
| `test/integration/ssh/ssh.connector.integration.spec.js` | the SSH suite — 14 cases |
| `test/integration/telnet/telnet.connector.integration.spec.js` | the telnet suite — 8 cases (real telnetd + real SOCKS5) |
| `test/integration/files/fileExplorer.integration.spec.js` | the file-explorer suite — 50 cases (per-protocol matrices over sftp/ftp/smb + standalone) |
| `test/integration/cloud/cloudSync.integration.spec.js` | settings-sync suite: upload from one `YAET_HOME`, download into a clean one, inspect the remote commit, wrong-password case |
| `test/integration/protocol/agentStdio.integration.spec.js` | MCP/ACP over real stdio subprocesses — 11 cases: schema, allowed/denied/unknown tools, malformed line, and ACP `session/prompt`, each asserting the stdout response **and** the audit lines |

Everything under `docker/` plus the compose files is intentionally *not* part of
the shipped image; the harness must not change what a user installs.

## How the pieces touch each other

- The repo is mounted read-only at `/src`; `YAET_HOME=/tmp/yaet` (tmpfs) so the
  run never writes `~/.yaet` and never leaves a `known_hosts` behind.
- `/keys` holds `ssh_host_ed25519_key` **and** its `.pub`. The specs read the
  `.pub` to build the expected `SHA256:` fingerprint, so a pin mismatch can never
  be "both sides of the test agree with each other and both are wrong".
- `/authkeys` is where a spec installs a freshly generated *client* public key.
  `sshd_config` carries `AuthorizedKeysFile .ssh/authorized_keys /authkeys/%u`,
  and sshd opens that file **at each authentication**, so writing the file is
  enough — no container restart, which is also how case 11 stages a changed key
  without touching the server.
- Remote side effects are verified **over SSH** (`wc -c`, `stat`, `wc -l`), never
  by reading a local file: `/tmp` is the container's tmpfs, invisible from the
  test container.

## Run it

```bash
npm run test:integration:docker   # build + --wait, then every spec inside the test container
npm run test:integration:cloud    # only the settings-sync suite + its disposable Git remote
npm run test:integration:host     # sshd published on 127.0.0.1:2222, ssh suite run by the host's node
npm run test:integration:down     # down -v (named volumes only)

# manual desktop e2e (Electron on the host, containers on loopback):
npm run test:e2e:desktop:up       # vnc (x11vnc) + rdp (xrdp, real PAM login)
npm run test:e2e -- test/e2e/_17_remote_desktop.spec.ts
npm run test:e2e:desktop:down

# SSH tab e2e (real sshd on 127.0.0.1:2222, tester/tester):
npm run test:e2e:ssh:up
YAET_E2E_SSH_CONTAINER=1 xvfb-run npx playwright test test/e2e/_18_ssh_tab.spec.ts
npm run test:e2e:ssh:down
```

Expected, from the last verified runs on this machine (arm64, Docker 29.6.2,
Compose 5.2.0, node 22.23.1):

- Historical run: `test:integration:docker` — `tests 42 / pass 42 / fail 0`, `duration_ms 26369`. This predates the current six-spec container suite; see [Integration Test Plan](../Integration-TestPlan.md) for the current inventory.
  (ssh suite + file-explorer suite in one `node --test` process), ~33 s wall from
  a cold stack because `--build --wait sshd ftp samba` has to bring up three
  services first.
- `test:integration:cloud` — `tests 1 / pass 1 / fail 0`, `duration_ms 884` on a warm stack
  (upload, remote-commit inspection, download into a clean `YAET_HOME`, wrong-password case).
- `test:integration:host` — `tests 11 / pass 11 / fail 0`. Verified cold (named
  volumes deleted, so the entrypoint regenerates the host key; `/tmp` dirs
  recreated by the script): `real 0m9.766s`, most of it sshd start-up. With the
  stack already up: `real 0m4.384s`, `duration_ms 3614`.

Teardown is **not** finished by `down` alone. Also run

```bash
rm -rf /tmp/yaet-it-host /tmp/yaet-it-home   # host-mode bind mounts + host-mode YAET_HOME
docker ps -a --filter name=yaet-integration --quiet | wc -l      # must print 0
docker volume ls --filter name=yaet-integration --quiet | wc -l  # must print 0
```

### Knobs the specs read

| Env | Default (container) | Notes |
| --- | --- | --- |
| `YAET_IT_SSH_HOST` / `YAET_IT_SSH_PORT` | `sshd` / `22` | host mode overrides to `127.0.0.1` / `2222` |
| `YAET_IT_SSH_USER` / `YAET_IT_SSH_PASSWORD` | `tester` / `tester` | test-only credentials; the defaults already match compose, which is why the host script passes neither |
| `YAET_IT_KEYS_DIR` / `YAET_IT_AUTHKEYS_DIR` | `/keys` / `/authkeys` | path *as the test process sees it* |
| `YAET_IT_SERVER_KEYS_DIR` / `YAET_IT_SERVER_AUTHKEYS_DIR` | `/keys` / `/authkeys` | path *as sshd sees it* (see Pitfall 10) |
| `YAET_HOME` | `<tmpdir>/yaet-it-home` | keeps `known_hosts` out of the real `~/.yaet` |
| `YAET_IT_VERBOSE=1` | off | mirrors ssh2's wire debug |

Remote scratch is `/tmp/yaet-it` inside the sshd container (fixed constant,
cleaned by the suite's `after` hook).

## Pitfalls (learned the hard way)

Each of these cost real debugging time. The symptom is listed first, because that
is what you will be staring at.

1. **A credential written through a tool can arrive on disk as the literal
   `***`.** An agent/tool layer that redacts secrets can redact *its own write*:
   `YAET_IT_SSH_PASSWORD=*** typed into a compose edit lands as the three
   characters `*`, `*`, `*`, sshd then rejects every login, and nothing in the
   error says "the password in the file is not the password you think it is".
   Worse, this also happened to a *path*: a value containing `auth` came out as
   `/tm<ellipsis>keys`.
   → Don't inline credential-looking literals at all: let the spec's own default
   supply the test password (that is why `test:integration:host` passes no
   `YAET_IT_SSH_PASSWORD`). After any edit of these files, check both artefacts:

   ```bash
   grep -n '\*\*\*\|\xe2\x80\xa6' test/integration/docker-compose*.yml \
     test/integration/docker/*.sh test/integration/docker/*.Dockerfile package.json \
     plugins/ssh-terminal/backend/ssh.connector.integration.spec.js
   ```

   Zero hits (this README is the only file allowed to contain `***`, and only
   inside backticks). Length/character-code dumps are more trustworthy than
   `grep`, because the same layer that mangled the file may also redact what it
   shows you — `node -e` printing `[...s].map(c => c.charCodeAt(0))` cannot lie.

2. **When authentication fails, interrogate the server before you touch OpenSSH
   configuration.** Two rounds ago this was misdiagnosed as an Alpine
   `shadow`/`mkpasswd` problem and a `mkpasswd -m md5` hack went into the
   entrypoint; the actual cause was Pitfall 1 and the hack was reverted.
   Bisect with the server, in this order:

   ```bash
   docker compose -f test/integration/docker-compose.yml exec sshd \
     cat /etc/shadow | cut -d: -f1-2          # is the hash even there, and is it a real hash?
   docker compose -f test/integration/docker-compose.yml exec sshd \
     ssh -o StrictHostKeyChecking=no tester@127.0.0.1 true   # password works inside the container?
   ```

   The second command is why the check must run in the **sshd** image: it has
   `/usr/bin/ssh`, `/usr/bin/ssh-keygen` (openssh 9.7p1), the **test** image has
   neither — it is `node:22-slim` plus `ssh2` and nothing else.

3. **A real PTY stream is full of CSI sequences.** Bracketed paste emits
   `\u001b[?2004h/l`, `ls --color=auto` emits `\u001b[1;34m`, bash emits `\r\n`.
   `raw.includes('hello')` passes while every structural assertion lies.
   → Use `ptyToText()` (strips CSI only, CRLF → LF; it never touches payload) and
   keep the anti-abstraction guard from case 1: the **raw** stream must still
   contain the `tester@sshd` PS1 prompt. A helper that makes output "clean enough
   to assert on" is exactly how a broken terminal looks green.

4. **`/src` is read-only, on purpose.** `fs.writeFileSync('/src/tmp.json')` gives
   `EROFS: unknown error, open` (reproduced). Write to `/tmp` (tmpfs) or let the
   remote process write it. The flip side: a file created in `/tmp` by a *remote*
   command lives in the sshd container, so verify it with `serverExec('wc -c ...')`,
   never with `fs.readFile`.

5. **The test container does not use the repo's `node_modules`.** The repo is
   mounted `:ro`, so dependencies are installed out-of-tree in `/deps` and reached
   through `NODE_PATH=/deps/node_modules`. A new dev dependency has to be added to
   `test/integration/docker/test.Dockerfile`, otherwise the host run passes and the
   container run dies on `require`. Keep the pinned version identical to
   `package.json` (`ssh2@1.17.0`): key-format behaviour differs between ssh2
   releases, and the host entry (`test:integration:host`) uses the repo tree, so
   two different ssh2s would quietly test two different parsers.

6. **Finishing means tearing down.** `npm run test:integration:down`, then the two
   `--quiet | wc -l` checks above must print `0`, plus `rm -rf /tmp/yaet-it-host
   /tmp/yaet-it-home` after a host run (`down -v` only removes *named* volumes,
   bind mounts are just host directories). `~/.yaet` must stay untouched —
   `stat -c '%y' ~/.yaet` before and after a run should not move.

7. **A mutation check must end with a byte-identical restore.** To prove an
   assertion can fail: `cp file file.bak`, break one thing, run, watch *that* case
   go red, `cp file.bak file`, then `sha256sum` both and require equality, then
   re-run the suite green. Without the hash you are trusting your memory of the
   edit, and "I think I put it back" has produced files that were restored but
   also edited.

8. **ssh2 1.17.0 cannot read a PKCS#8 private key.** `crypto.generateKeyPairSync`
   emits PKCS#8, and `Client.connect` then throws
   `Cannot parse privateKey: Unsupported key format` — verified for all four
   combinations (DER/PEM × Buffer/String). `ssh2/lib/protocol/keyParser.js` only
   matches `openssh-key-v1`, PEM types `RSA|DSA|EC`, or PPK. And there is no
   `ssh-keygen` in the test image to convert, so case 10 serialises the key
   itself: JWK encoding to get the 32-byte seed and public point, then a
   hand-built unencrypted `openssh-key-v1` block (`cipher none`, `kdf none`, two
   identical random `checkint`s, `string pubkey` + `string priv` where priv is
   `seed‖pub`, then 1..8 bytes of `1,2,3, and so on` padding). If you touch that code, note
   that sshd accepts the public line and ssh2 accepts the private PEM, but
   *neither* would notice a wrong padding byte — that is why case 10 grounds both
   halves with `ssh-keygen -lf` on the server instead of trusting either parser.

9. **`StrictModes` decides whether a bind mount can hold `authorized_keys`.**
   OpenSSH refuses an `authorized_keys` if the file, or **any directory above it**,
   is group- or world-writable (world-writable is tolerated only with the sticky
   bit). That is why the host overlay mounts `/tmp/yaet-it-host/...` and not
   `./tmp/...`: this working tree is `drwxrwxr-x` and `/workspace` is
   `drwxrwxrwx`, so a repo-local mount fails publickey with the generic
   `All configured authentication methods failed` (Pitfall 1's error text, a
   completely different cause). `/tmp` is `1777`, so it passes. In the container
   stack the entrypoint `chmod 755 /authkeys` instead of setting `StrictModes no`
   — switching StrictModes off would also stop checking `~/.ssh`.

10. **A path the test process sees is not the path sshd sees.** In container mode
    both are `/keys` and `/authkeys`, so nothing reveals the bug; in host mode
    they are host paths bind-mounted into the container, and the server-side probe
    reported `ssh-keygen: /tmp/yaet-it-host/authkeys/tester: No such file or
    directory` for a file that plainly existed on the host. Hence
    `SERVER_KEYS_DIR` / `SERVER_AUTHKEYS_DIR`, and `serverKeyInfo()` resolving
    `path.posix.join(SERVER_AUTHKEYS_DIR, path.basename(local))`.

11. **Two sessions sharing this compose project will fight over the container.**
    The project name is fixed (`name: yaet-integration`). If another session runs
    `up -d --build --wait sshd ftp samba` with the base file while the host overlay
    is deployed, compose recreates `sshd` **without** the published port and the
    host run dies instantly with `connect ECONNREFUSED 127.0.0.1:2222` (97 ms,
    before any assertion). Confirm the mount and the port with
    `docker ps --filter name=yaet-integration-sshd --format '{{.Ports}}'` — it must
    read `127.0.0.1:2222->22/tcp` — and re-run `npm run test:integration:host`.

12. **Compare fingerprints literally, not with a RegExp.** `fingerprintSHA256()`
    already returns the `SHA256:` prefix and base64 is full of `+` / `/`, so
    `new RegExp('SHA256:' + fp)` both duplicates the prefix and mis-quotes the
    body. Use `text.includes(fp)`.

13. **Never restart the server to change what the client believes.** Case 11
    needs a *changed* host key: pinning a different key in the local
    `known_hosts` store is enough, because sshd keeps presenting its real key.
    Restarting `sshd` would regenerate `/keys` (the entrypoint only generates when
    the file is absent), and then the next case would be verifying a key nobody
    pinned — a flake factory.
