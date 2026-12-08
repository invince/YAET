# Plugin Runtime Performance

Baseline and gate for the out-of-process plugin runtime (#312, following #306
D3). Every plugin backend is now a forked child (see
`docs/plugin-development.md`), so terminal output, remote-desktop frames and
session control all cross an IPC hop that did not exist before. This page
records what that hop costs and what the CI gate treats as a regression.

The harness is a standalone script, not an e2e:

```bash
npm run bench:plugin-runtime
```

It spawns a fixture plugin twice — once through the shipped subprocess path and
once through the test-only `processRuntime: false` path (`PluginManager`'s
legacy in-process loader) — and runs the same workload in both. The in-process
run is the "no IPC hop" baseline; the difference between the two is the cost of
the runtime, not the cost of the workload.

The byte sources are fixtures (a synthetic `output` stream for the terminal, a
fake RFB server for VNC), but everything between the source and the observer is
shipped code: the plugin child bootstrap, the session/connector shims, the wire
`encode`/`decode`, the forked transport, `PluginRuntimeHost`, `SessionRegistry`,
and the real `VncDesktop` connector. Nothing mocks the runtime.

Startup cost and resident memory are measured separately in
[`plugin-startup-baseline.md`](plugin-startup-baseline.md) (#318): this page
is about what the runtime costs once a session is running, not what it costs
to start one.

## What is measured

| Metric | Workload | What the number means |
| --- | --- | --- |
| **Terminal throughput** | one session emits 10 MiB in 64 KiB `output` events | first byte produced in the plugin → last byte observed by the main-process session proxy; p50/p95 delivery time and MB/s, plus RSS |
| **VNC frame latency** | a fake RFB server in main streams 4 KiB frames every 8 ms | per-frame latency from the source writing the frame to a WebSocket client in main receiving it, through the **shipped** `VncDesktop` relay running in the child (subprocess) or in main (baseline); p50/p95/p99 |
| **Reconnect** | SIGKILL the child, then respawn | time until the host notices the exit (`plugin.loaded === false`), and time to boot a fresh runtime with the session registered and alive |

Each metric records both modes. The reference run is committed in
`scripts/bench/plugin-runtime.baseline.json`; CI compares the current run to it.

### Deliberate scope limits

- **VNC frame latency is the relay, not the canvas.** The shipped connector is
  copied into the fixture and runs where the plugin runtime runs it; a fake RFB
  source and a WebSocket client both live in main. This measures what moving
  the relay into a child costs. It does not include noVNC decode or canvas
  paint, and the real end-to-end path (real x11vnc, real canvas) is covered by
  `test/e2e/_17_remote_desktop.spec.ts`, which needs the container stack and a
  browser — the e2e harness this issue explicitly excludes. Note also that VNC
  frames travel over a loopback WebSocket, not the JSON IPC; only the process
  that hosts the relay changed.
- **Reconnect is the runtime's restart, not a profile-specific reconnect.**
  Connectors implement their own backoff; the benchmark measures what the
  runtime contributes: exit detection + fresh child + re-registration.
- The in-process numbers are not realistic targets. It hands a
  `Buffer` to a listener in the same tick, while the subprocess path base64
  encodes every chunk for IPC. The ratio is a sanity check only; the absolute
  MB/s floor is the real gate.

## Reference numbers

Reference run: 2026-12-08, Node v22.23.1, linux-arm64 (20 vCPU, 121 GiB,
DGX Spark class host). `--rounds 5 --reconnect-rounds 5`.

| Metric | subprocess | in-process baseline |
| --- | --- | --- |
| Terminal p50 / p95 delivery | 45.6 ms / 56.1 ms | 0.13 ms / 0.36 ms |
| Terminal p50 / p95 throughput | 219 / 314 MB/s | ~77 GB/s |
| Terminal main RSS delta / child peak | 61 MB / 88 MB | 0 MB / n/a |
| VNC frame p50 / p95 / p99 | 0.42 / 0.62 / 0.83 ms | 0.21 / 0.33 / 0.39 ms |
| VNC frame p95 overhead vs baseline | 0.29 ms | — |
| Reconnect error surface p50 / p95 | 10.7 ms / 10.8 ms | ~0 ms |
| Reconnect respawn p50 / p95 | 63.3 ms / 85.9 ms | 0.26 ms / 0.32 ms |

Reading it: a 10 MiB terminal burst takes ~46 ms to reach main (≈220 MB/s
through base64+IPC), a 4 KiB VNC frame costs ~0.4 ms through the child relay
(≈0.2 ms more than running the relay in main), and a dead child is noticed in
~11 ms and replaced in ~85 ms. None of those are near what a terminal/VNC
session can perceive at human scale, but they are now recorded so a future
change that, say, doubles the frame cost is visible.

## Thresholds and the gate

`scripts/bench/plugin-runtime.js` fails (exit 1) when any of these is exceeded.
The thresholds live in the baseline file so a re-baseline can retune them.

| Check | Threshold |
| --- | --- |
| Terminal p50 throughput | ≥ 20 MB/s |
| Terminal p50 delivery | ≤ 1500 ms |
| Terminal subprocess/in-process ratio | ≥ 0.0005 (sanity only) |
| VNC frame p50 / p95 / p99 | ≤ 20 / 60 / 100 ms |
| Reconnect error surface p95 | ≤ 1500 ms |
| Reconnect respawn p95 | ≤ 5000 ms |
| Terminal throughput vs committed baseline | ≥ 50% of baseline |
| Frame / reconnect p95 vs committed baseline | ≤ 3× baseline |

The baseline comparisons are deliberately loose: CI runners differ from the
reference host, and the absolute caps already catch a genuine regression. If
hardware changes make the reference numbers misleading, re-record them:

```bash
npm run bench:plugin-runtime -- --update-baseline
```

`--update-baseline` writes the current measurement and the default thresholds.
Review the diff before committing it: a much slower number is a regression, not
a new baseline.

### CI

`.github/workflows/bench.yml` runs on changes to the plugin runtime and on
manual dispatch. It is a separate, non-blocking workflow (`continue-on-error`)
so a laptop-vs-runner difference cannot hold up a release. It runs the gate's
self-test first:

```bash
node scripts/bench/plugin-runtime.js --self-test-gate
```

The self-test feeds the comparison a healthy measurement and an obviously
regressed one and asserts that the gate passes the first and fails the second.
That proves the gate really can go red; it is not just a green step that never
fires.

## Options

```text
--rounds N            measured rounds per metric        (default 5)
--bytes N             terminal bytes per round          (default 10 MiB)
--chunk N             terminal chunk size               (default 64 KiB)
--frame-count N       frames per round                  (default 120)
--frame-size N        bytes per frame                   (default 4096)
--frame-interval N    ms between frames                 (default 8)
--reconnect-rounds N  kill/respawn cycles               (default 5)
--update-baseline     rewrite scripts/bench/plugin-runtime.baseline.json
--self-test-gate      feed the gate a regression and assert it fails
--json                also print the raw measurement object
--out FILE            write the raw measurement object to FILE
```

## If a number is unacceptable

Do not change the wire protocol to pass the gate. The point of #312 is to
measure first. Batch transfer or shared memory is a design change and belongs
in its own issue (as the issue body says); a gate failure should link to that
discussion, not quietly retune the threshold.
