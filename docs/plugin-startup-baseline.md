# Plugin Startup and Memory Baseline

Baseline for **starting the real bundled plugin backends** (#318), after lazy
loading (#317). It complements
[`plugin-runtime-performance.md`](plugin-runtime-performance.md) (#312) and does
not repeat it:

| This page (#318) | `plugin-runtime-performance.md` (#312) |
| --- | --- |
| fork → `ready` time per plugin | terminal throughput, VNC frame latency |
| hot repeat call while the child is up | reconnect after a killed child |
| resident RSS/PSS of main + children | runtime overhead vs an in-process baseline |
| every real bundled plugin becomes ready and registers its routes/connector | one fixture plugin under load |

## What the check does

`scripts/plugin-startup.js` starts all shipped backends (`plugins/*` with
`enabled !== false`; at least 10 are expected, more is fine), using the real
`backend/index.js` - no fixture:

- **GUI entry** - `PluginManager.discover()` → `loadAll()` (must fork nothing),
  then the first need for each plugin. It asserts, per plugin:
  - the child announced a handler for **every `manifest.ipc.invoke` channel**
    (read from the host's own `_channels` bookkeeping after the start);
  - the child did **not** try to register a channel the manifest does not declare
    (`PLUGIN_CHANNEL_DENIED` in the log);
  - the connector type is registered and no longer a lazy placeholder.
- **headless entry** - `bootstrapPlugins()` from
  `back/src/host/plugins/loader.js` (the CLI/MCP/ACP composition root). It must
  also fork nothing; the first `createConnector(type)` method call starts the
  backend and the connector must then be registered. This entry runs with
  `routes: false` - no IPC is installed in a headless host - so it verifies the
  backend starts and its connector registers, not its routes.
- Each backend must log `ready (pid N)` exactly once and never hit
  `PLUGIN_RUNTIME_TIMEOUT` or a start failure. `rdp-remote-desktop` is the one
  exception for connector registration: it is IPC-only by design and exposes no
  runtime factory.

> Why the route half is phrased that way: since #317 `loadAll()` installs a lazy
> placeholder for every declared channel, so "the manifest channel has a handler"
> is true before any backend has run and proves nothing (measured: renaming the
> channel a backend registers left that check green). `manifest.ipc.send` / `on`
> are direction-only declarations - `session.disconnect.terminal.ssh`,
> `ssh.hostkey.prompt` and `session.connect.rd.vnc` are plugin→renderer sends that
> are never registered - so only `invoke` is required to be owned by the child.

```bash
node scripts/plugin-startup.js            # both entries, table
node scripts/plugin-startup.js --entry gui
node scripts/plugin-startup.js --json --out plugin-startup.json
node scripts/plugin-startup.js --self-test # validator must reject five bad shapes
```

The self-test is what makes the CI check trustworthy: it feeds the validator a
missing plugin, an unready plugin, a failed start, a manifest invoke channel the
child never registered, and an undeclared channel the child tried to register -
and asserts each is rejected (plus that a fully registered plugin is accepted).

## Measurement method

- Cold: wall time from the first need to the `ready` handshake, one plugin at a
  time (sequential, so the numbers are per-plugin, not contended).
- Hot: the same need immediately repeated while the child is already up.
- Memory: after all 10 children are up, `VmRSS` from `/proc/<pid>/status` and
  `Pss` from `/proc/<pid>/smaps_rollup` for main and each child.

## Reference run

2026-12-08, Node v22.23.1, linux-arm64 (DGX Spark class host, 20 vCPU).
Numbers move with load and host; they are a baseline, not a gate.

```
Plugin startup baseline (#318) - node v22.23.1, linux-arm64

entry     plugin                  cold ms   hot ms   child RSS/PSS
gui       ftp-file-explorer           107        0   72296 / 34074 KB
gui       rdp-remote-desktop           97        0   62956 / 23688 KB
gui       samba-file-explorer          70        0   64332 / 24715 KB
gui       scp-file-explorer           106        0   75112 / 33265 KB
gui       serial-terminal              57        0   61420 / 21041 KB
gui       sftp-file-explorer          116        0   75972 / 33397 KB
gui       ssh-terminal                 83        0   66520 / 24186 KB
gui       telnet-terminal              85        0   61456 / 20261 KB
gui       vnc-remote-desktop           93        0   64024 / 21923 KB
gui       winrm-terminal               60        0   60788 / 19143 KB
headless  ftp-file-explorer            96        0   74224 / 35588 KB
headless  rdp-remote-desktop           58        0   62888 / 23754 KB
headless  samba-file-explorer          70        0   64304 / 24549 KB
headless  scp-file-explorer            89        0   75904 / 33779 KB
headless  serial-terminal              97        0   60816 / 20428 KB
headless  sftp-file-explorer           92        0   75440 / 32360 KB
headless  ssh-terminal                 98        0   66612 / 23758 KB
headless  telnet-terminal              57        0   61252 / 20040 KB
headless  vnc-remote-desktop           85        0   62980 / 20942 KB
headless  winrm-terminal               96        0   60656 / 19015 KB
gui: children at prepare 0; main RSS/PSS 56860 / 16317 KB; 10 children RSS/PSS 664876 / 255693 KB
headless: children at prepare 0; main RSS/PSS 57668 / 17062 KB; 10 children RSS/PSS 665076 / 254213 KB
```

Reading it: lazy loading means app start forks nothing. Each first need costs
roughly 50–120 ms, and once a backend has run every plugin keeps ~60–76 MB RSS
(~19–36 MB PSS) resident. The whole bundled set is ~650 MB RSS / ~255 MB PSS —
use **PSS** for "how much memory this actually costs": RSS charges every shared
page to every process, so the ten children "own" ~400 MB of Node runtime that the
OS stores once. Idle reclamation is a separate issue (#319).

## What it catches (measured, not assumed)

- **A backend that fails to start**: appending `throw new Error('boom')` to
  `plugins/winrm-terminal/backend/index.js` →
  `plugin-startup: gui: winrm-terminal: start failed (boom)` plus the child's own
  `error [pluginRuntime] winrm-terminal fatal: boom`, exit 1.
- **A route that never registers**: renaming the channel
  `ssh-terminal` registers from `session.metrics.ssh` to `session.metrics.SSHX`
  (so the manifest's `invoke` is no longer answered) →
  `gui: ssh-terminal: invoke channel not registered by the child:
  session.metrics.ssh; ssh-terminal: child tried an undeclared channel: … refused
  handle:session.metrics.SSHX (PLUGIN_CHANNEL_DENIED)`, exit 1. The pre-review
  version of this check stayed green on exactly that mutation, which is why it was
  rewritten.
- **Lazy loading broken**: any `loadAll()` that forks a child trips
  `gui: loadAll forked N children`.


## E2E acceptance command

The startup check above is not a browser test. For the real GUI sweep, run the
plugin specs **together** with the container-backed desktop/file/ssh env vars -
running a subset hides the token/route race that only shows up when a remote
desktop session has run first (#321):

```bash
# containers up first (see test/integration/docker-compose.yml + e2e overlay)
flock -w 900 /tmp/yaet-e2e.lock -c 'xvfb-run -a env \
  YAET_E2E_DESKTOP_CONTAINERS=1 YAET_E2E_SSH_CONTAINER=1 YAET_E2E_FILE_CONTAINERS=1 \
  npx playwright test test/e2e/_16_*.spec.ts test/e2e/_17_*.spec.ts \
    test/e2e/_25_*.spec.ts test/e2e/_26_*.spec.ts \
    test/e2e/_27_*.spec.ts test/e2e/_28_*.spec.ts --reporter=line'
```

For the full plugin sweep, use the same env vars and pass every `_16`–`_30`
spec in one invocation instead of a subset. The lock and `xvfb-run` are the same
ones the e2e workflow uses.

## Idle reaping (#319)

A backend that has been completely idle for `general.pluginIdleReapSeconds`
(default **300 s**, `0` or negative disables) is stopped and forked again on the
next need. "Completely idle" means, at the moment the timer fires: no session in
the registry, no in-flight IPC/session/terminal/express/connector request, and no
renderer listener beyond the lazy placeholder. The stop is the ordinary
`stop()` (shutdown → 2 s grace → `SIGKILL`); the placeholders stay installed so
the same channel wakes the plugin again. There is no in-process fallback: after a
reap the plugin is simply gone until the next need forks it. The old child's
sessions are unregistered and its channel handlers released first, so the new
child starts from a clean state (nothing is replayed).

Measured on the same host as the reference run above, all 10 bundled backends
started and then reaped with `_maybeReap` (a 3600 s threshold so nothing reaped
during startup):

```
before reap: 10 children  RSS 642572 KB  PSS 244922 KB
after reap:   0 children  RSS      0 KB  PSS      0 KB
main process during both:  RSS  61944 KB  PSS  41425 KB
```

The whole resident cost of the bundled set (~245 MB PSS, ~643 MB RSS) is
returned; main does not shrink because the Node runtime is already there. A
plugin touched again pays the 50–120 ms cold start from the table above - that
trade is the point of the threshold, not a regression.

## CI

`.github/workflows/plugin-startup.yml` runs the self-test and then both entries on
pushes to `master-2027` / `master` and on pull requests that touch plugins, the
plugin runtime, the connector registry or the headless loader (and by
`workflow_dispatch`). The timing and memory numbers are printed and uploaded as an
artifact; they are not compared against a threshold (a slower runner must not fail
the build). A plugin that does not become ready, a route/connector that does not
register, or a lazy `loadAll()` that forks, is a hard failure - that is the
regression this job exists to catch.
