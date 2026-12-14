# Headless CLI

Run YAET on machines without a desktop (servers, containers, agents).
The headless machine has no `cloud upload` on purpose — edit in the GUI,
upload there, re-download here. `cloud setup` only writes the local sync
config (`cloud.json`, encrypted); pushing still happens in the GUI.

The packaged app does **not** unpack: `back/src/adapter/cli/` ships inside the
asar and the installed binary dispatches CLI commands itself.
From source, the equivalent entry point is `node back/src/adapter/cli/index.js`.

```bash
# installed (.deb): full path is /opt/YetAnotherElectronTerm/yet-another-electron-term
/opt/YetAnotherElectronTerm/yet-another-electron-term doctor
/opt/YetAnotherElectronTerm/yet-another-electron-term cloud download
# from source
node back/src/adapter/cli/index.js doctor
```

Below, `yaet` is a small shim. It forwards CLI commands to the installed
binary **plus the flags Chromium requires without a display**
(Electron initializes the Ozone platform before `main()` runs, so
omitting them fails with `Missing X server or $DISPLAY`). `yaet --mcp` and
`yaet --acp` are special-cased: on .deb installs the shim `exec`s the stdio
server as pure Node (`ELECTRON_RUN_AS_NODE=1` + the asar-embedded `cli.js`),
replacing its own process — no Chromium child is spawned and nothing Chromium
stays resident. This is ~44 MB PSS instead of ~78 MB for a server hosted in the
Electron main process. On AppImage installs there is no stable path into the
mounted squashfs, so the headless flags apply and the server runs inside the
Electron main process.
The shim template ships inside the package (`scripts/yaet`, read from
the asar — never unpacked). Install it once (works for every shell,
systemd units, and agents — no per-shell alias needed):

```bash
# first call uses the full path; as root it lands in /usr/local/bin,
# otherwise in ~/.local/bin (add that to PATH yourself)
sudo /opt/YetAnotherElectronTerm/yet-another-electron-term doctor --fix-shim
```

`--disable-gpu --disable-logging` silence the GPU-process and Chromium
stderr spam. The remaining `dbus` ERROR lines are harmless noise on
servers without a session bus. CLI commands (`doctor`, `masterkey`,
`cloud`, `known-hosts`, `upgrade`) exit promptly instead of letting
Electron tear down windowing code that doesn't exist headless — the CLI
calls `process.exit` itself. Exit codes are the documented ones: **0**
success, **1** error, `known-hosts` **2** unknown key / **3** changed key,
`upgrade` **2** update available but a manual step is required, and
**78** when a privileged command cannot write its audit line. The
long-running servers (`mcp`, `acp`) of course stay alive until their
transport closes.

> Only `masterkey`, `cloud`, `doctor` and `upgrade` are dispatched as bare
> subcommands by the packaged binary (and `--mcp` / `--acp` as mode flags).
> Everything else — `known-hosts` in particular — must go through `--cli`
> (`yaet --cli known-hosts list`); a bare `known-hosts` starts the GUI and
> then dies without a display.

## 0. Install on a server (no FUSE)

AppImage needs `libfuse.so.2` to run, which headless servers often lack.
Use the .deb release instead:

```bash
sudo apt install ./YetAnotherElectronTerm-*.deb
/opt/YetAnotherElectronTerm/yet-another-electron-term doctor
```

## 1. Bootstrap (do once per headless machine)

```bash
# 0. install the yaet shim (once per machine; needs the .deb present)
sudo /opt/YetAnotherElectronTerm/yet-another-electron-term doctor --fix-shim

# 1. install the master key (hidden prompt, typed twice)
yaet masterkey set
# writes <configDir>/.masterkey with mode 0600

# 2. point the environment at it (shell profile, systemd EnvironmentFile, …)
export YAET_MASTER_KEY_FILE=~/.yaet/.masterkey

# 3. point the sync config at your git repo (new machine only;
#    skip if you copied ~/.yaet/cloud.json over from the GUI machine)
yaet cloud setup --url https://gitea.example.com/you/yaet-config.git \
  --login you --password-stdin <<<"$GIT_PASSWORD"
# --download chains a download right after writing the config

# 4. pull the GUI-configured profiles/secrets/settings
yaet cloud download

# 5. verify
yaet doctor

# 6. serve (runs as pure Node on .deb installs — no flags needed)
yaet --mcp
#    …or serve ACP instead, same binary, same flags
yaet --acp
```

`--mcp` and `--acp` are symmetric: both are handled inside the packaged app
before Electron/GUI initializes. In a headless shell an older build that lacks
`--acp` ignores the flag, boots the GUI and dies with `Missing X server or
$DISPLAY`.

Config dir is `~/.yaet` (`$YAET_HOME` overrides the base,
`NODE_ENV=development` uses the isolated `~/.yaet-debug`).

## 2. Command reference

### `masterkey set [--file <path>] [--key <key> | --stdin] [--force]`

Stores the master key in a `0600` file. Default path is
`$YAET_MASTER_KEY_FILE` if set, else `<configDir>/.masterkey`.
Key input, in order of preference for headless use:

1. `--stdin` (recommended): `printf '%s' "$KEY" | yaet masterkey set --stdin`.
   No TTY games, no echo, nothing visible in `ps`. Single entry —
   confirm the key out-of-band before piping.
2. Interactive prompt (needs a TTY): hidden, typed twice (`[1/2]`, `[2/2]`).
3. `--key` (discouraged): leaks into shell history and `ps` output;
   automation without a TTY only.

If `profiles.json` already exists, the key is verified against it before
writing (use `--force` to override).

### `masterkey check [--master-key <key>]`

Resolves the key and probes decryption of `profiles.json`.
Prints the source (`env:` / `file:` / `keyring`) and key length —
never the key itself. Exit 1 on failure.

### `cloud status [--master-key <key>]`

Decrypts `cloud.json` and shows the sync URL (credentials masked),
login, synced items, which files exist locally, and whether the
configured proxy id resolves. Fails clearly when `cloud.json` is
absent ("configure cloud sync in the GUI first").

### `cloud setup --url <git-url> --login <user> [...]`

Writes the local sync config (`cloud.json`, encrypted with the master key)
on a fresh headless machine — the step `cloud download` needs before its
first run. Existing `cloud.json` requires `--force` (or a TTY confirm).

```bash
# --password-stdin preferred (nothing in history/ps);
# omit password flags for a hidden TTY prompt
printf '%s' "$GIT_PASSWORD" | yaet cloud setup \
  --url https://gitea.example.com/you/yaet-config.git \
  --login you --password-stdin

# options
# --download        run a download right after writing the config
# --password <pw>   discouraged: leaks into history/ps; TTY-less automation only
```

### `cloud download [--master-key <key>]`

Clones the sync repo and replaces the local JSON files.
Existing files are backed up to `<configDir>/backup/` first
(handled inside `CloudService`). Prints per-file `ok:` / `ko:` lines.

### `known-hosts probe|pin|import|list`

Headless counterpart of the GUI host-key approval modal (A3). The SSH
connector is fail-closed: MCP/ACP `ssh_*` calls reject any host key not
pinned in `<configDir>/known_hosts`. On a fresh headless machine nothing
is pinned, so every connection fails with
`Unknown SSH host key for profile <name> (not in known_hosts); … sha256=SHA256:…`
(the message names the profile, never the remote host; a jumper connection is
labelled by hop, e.g. `profile bastion (hop 1)`).
The error message (and the MCP client's log) carries the fingerprint; agents
should relay it to the human, who confirms it out of band, then pins it
with `pin --fingerprint`:

```bash
# connect once and show what the server presented (nothing is stored)
# (`known-hosts` is not on the bare-subcommand path — always go through --cli)
yaet --cli known-hosts probe <profileName>
# or with manual credentials
yaet --cli known-hosts probe --host 10.0.0.5 --username root

# pin ONLY the exact fingerprint you confirmed
yaet --cli known-hosts pin <profileName> --fingerprint SHA256:xxxx

# bulk path: import your OpenSSH trust (hashed |1|… lines are skipped)
yaet --cli known-hosts import            # defaults to ~/.ssh/known_hosts
yaet --cli known-hosts list
```

`pin` stores the key only when the fingerprint passed on the command
line matches the key the server actually presented — a mismatch aborts
with "NOT stored", so replaced/error-text injected fingerprints cannot
be persisted silently. Re-running `pin --fingerprint <new>` after a
verified server replacement is the deliberate way to update a rotated
key. Exit codes: 0 ok, 1 error, 2 unknown key, 3 changed key.

MCP clients without shell access can run the same two-step flow with the
`yaet_known_hosts` tool: `action:"list"`, `action:"probe"`, then
`action:"pin"` with the confirmed `fingerprint`. `pin` applies the same
exact-match rule and never overwrites a different pinned key.

### `upgrade [--check]`

Compares the running build's version (read from the manifest inside the asar)
with the latest release of `invince/YAET-RELEASE` and upgrades what it can:

| Layout | Behaviour |
|---|---|
| AppImage in `~/.local/bin` (from `install.sh`) | downloads the new AppImage and replaces it in place (temp file, `chmod 755`, atomic rename) |
| `/opt` deb/rpm install | cannot replace itself — prints the `curl` + `sudo apt-get install` commands for this machine's arch and exits **2** |
| nothing installed | prints the `install.sh` one-liner |

```bash
yaet upgrade --check    # compare only, never downloads; exit 0 either way
yaet upgrade            # AppImage: replaces itself; deb: prints commands, exit 2
```

Exit codes: 0 up to date or upgraded, 1 error, 2 update available but a manual
step is required.

Subcommands do not run inside Chromium: the binary re-executes itself as plain
Node (`ELECTRON_RUN_AS_NODE=1`) and strips Electron/Chromium switches
(`--no-sandbox`, `--ozone-platform=headless`, `--disable-gpu`, …) before
handing argv to the command. So a display-less server needs no `$DISPLAY`, and
a command that talks to the network is never cut short by Chromium shutting
down.

One caveat is outside our reach: **as root, Electron itself refuses to start
without `--no-sandbox`** (a C++ check that runs before any JavaScript). Pass
it — it is stripped again before the subcommand runs, so it does not confuse
the subcommand parser:

```bash
# root on a /opt install: the flag is required by Electron, then discarded
/opt/YetAnotherElectronTerm/yet-another-electron-term upgrade --check --no-sandbox

# non-root: no flags needed at all
~/.local/bin/YetAnotherElectronTerm.AppImage upgrade --check
```

### `doctor [--fix-shim]`

Local-only self-check, no network: config dir, key resolution,
`settings.json` parse, per-file decrypt of
`profiles/secrets/cloud/proxies.json` (missing = `[WARN]`,
undecryptable = `[FAIL]`), URL presence in `cloud.json`, and whether
the `yaet` shim is on PATH (missing = `[WARN]`).
Exit 0 only when there are no `[FAIL]` lines.

`--fix-shim` installs the shim when absent: `/usr/local/bin/yaet`
as root, otherwise `~/.local/bin/yaet` (you may need to add
`~/.local/bin` to PATH yourself).

## 3. Master key resolution order

Explicit `--master-key` → `YAET_MASTER_KEY` →
`YAET_MASTER_KEY_FILE` (single trailing newline stripped) →
OS keyring via keytar (desktop only). MCP/ACP servers and all
commands above use this same order (`back/src/runtime/credentials/masterKey.js`).

Keep the key file at `0600`, owned by the user running the server.
Back it up together with `~/.yaet` — losing it means the encrypted
JSONs cannot be decrypted.

## Policy and audit on the headless path

Everything a headless agent (or a headless human running a CLI subcommand) does
goes through the same lifecycle as the GUI — see
[`execution-lifecycle.md`](execution-lifecycle.md).

- **MCP / ACP tool calls** are audited as `ingress → decision → result` in
  `~/.yaet/audit-YYYY-MM-DD.log`. A dangerous command is refused and leaves
  **two** lines (no `result`) — that asymmetry is the evidence that the call was
  denied rather than crashed.
- **`ask` never waits on a headless caller.** There is no UI to approve an
  interactive prompt, so a rule that would ask the user is resolved as a denial
  immediately instead of blocking until a timeout.
- **CLI subcommands** (`masterkey`, `known-hosts`, `cloud`, `doctor`, `upgrade`)
  are audited as `caller: "cli"`, `tool: "cli:<name>"`. `masterkey` and
  `known-hosts` are privilege actions: if the audit line cannot be written, the
  command refuses to run (`AUDIT_UNAVAILABLE`, exit code 78).
- Credentials never reach the log: `masterkey.*` channels record their arguments
  as `[REDACTED]`.

```bash
# see what the server did, and under which rule
tail -n 20 ~/.yaet/audit-$(date +%F).log | grep -E '"phase":"decision"'
```

## 4. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `No master key found…` | neither env var set and no keyring — run `masterkey set` |
| `decrypt failed (wrong master key?)` | key file doesn't match the key that encrypted the JSONs — restore the matching-era key |
| `No cloud.json found…` | never configured here — run `cloud setup` or copy `cloud.json` from the GUI machine |
| `doctor` FAIL on one file only | that file was overwritten while the key mismatched — restore from `backup/` or re-download |
| `dlopen(): error loading libfuse.so.2` | AppImage needs FUSE — use the .deb release instead (see §0) |
| `Missing X server or $DISPLAY` | Chromium headless flags missing — call through the `yaet` shim, not the raw binary |
| `Unknown command/subcommand` | bare form needs the full words, e.g. `masterkey set` — not `masterkey se` |
| `Unknown SSH host key for profile <name> …` | host not pinned yet — `yaet --cli known-hosts probe` then `pin --fingerprint` (or `import ~/.ssh/known_hosts`); MCP clients can use `yaet_known_hosts` with `action:"probe"` → `action:"pin"` |
| `SSH host key for profile <name> has changed` | server was replaced/reinstalled or MITM — verify out of band, then `pin --fingerprint <new>` |

## 5. Detached exec runtime notes

MCP and ACP do not expose tunnel tools; tunnel lifecycle stays in the
Electron GUI/CLI so an agent cannot start a public tunnel or bypass the
per-connection approval flow.

`exec_detach`, `exec_read`, and `exec_kill` are available on both MCP and
ACP. Detached commands
write stdout/stderr into per-pid output files under a per-job temp directory
(`/tmp/yaet-mcp-exec-*`, created with `mkdtemp` — there is no override), and
the server tracks spawned pids in memory (default caps: 200 jobs, 60-minute
retention). `exec_kill` refuses pids that were not spawned by the same MCP
server.

Full-output spills (`capture:"disk"`) use `/tmp/yaet-mcp-output-*` and are
bounded by `YAET_MCP_SPILL_MAX_BYTES` (256 MiB per output),
`YAET_MCP_SPILL_MAX_TOTAL_BYTES` (1 GiB shared), `YAET_MCP_SPILL_MAX_ENTRIES`
(20) and `YAET_MCP_SPILL_RETENTION_MS` (60 min).

## 6. PTY session tools runtime notes

MCP and ACP `session_attach`, `session_send`, `session_read`, `session_close`,
and `session_list` open interactive SSH or local PTY sessions inside the YAET
protocol-server process. `session_attach` returns a process-local `sessionId`,
and `session_send`/`session_read` return captured PTY deltas by advancing a
byte-offset cursor. SSH attach uses the same profile/credential rules as
`ssh_execute`; local attach uses YAET's `LocalTerminalSession` PTY connector.
The registry is in-memory, caps the current process at 50 tracked sessions,
prunes closed sessions after 60 minutes, and stores each session's retained
output buffer under `YAET_MCP_SESSION_MAX_BUFFER_BYTES` (default 1 MiB).