# AGENTS.md

Orientation for an AI agent (or a human in a hurry) working in this repo.
It is deliberately short: the rules below are the ones that have tests behind
them. Everything else lives in the [GitHub wiki](https://github.com/invince/YAET/wiki) and is linked at the bottom.

**YAET** is an Electron + Angular desktop app that manages terminal and file
connections to many hosts. Every connection type is a plugin. The same
capabilities are exposed through five entry points — Electron IPC, the built-in
AI chat, MCP (stdio), ACP (stdio) and the CLI — and all five share one runtime.

---

## Hard rules

Each of these has a failing test if you break it. Do not "temporarily" bypass
one; if the rule is wrong, change the rule and its test in the same commit.

1. **Adapters declare intent; execution owns the lifecycle.**
   An adapter must never write policy decisions or audit lines. Agent call sites
   go through `runTool()` (`runtime/execution/toolRunner.js`); human ones through
   `humanExecution.run()`. `back/src/runtime/boundary.spec.js` enforces it and
   will fail if an adapter imports `runtime/audit/`.

2. **There is exactly one approval queue.**
   `runtime/policy/approvalQueue.js` holds the only pending table, timeout and
   event model. Do not add a second map or timer; do not invent new IPC
   channels — approvals use `policy.approval-*`.

3. **The agent surface takes a profile, never a credential.**
   MCP/ACP/AI tools accept `profileId` / `profileName`. `host`, `port`,
   `username`, `password`, `privateKey` are rejected with
   `MANUAL_CREDENTIALS_FORBIDDEN` (`resolveAgentProfileConfig()`), and host-key
   errors name the profile rather than the address. The human paths (GUI, CLI
   `known-hosts probe/pin`) still accept manual connection fields — the
   distinction is *who is calling*, not which fields exist.
   Enforced by `runtime/tools/shared/schema-credentials.spec.js`.

4. **`deny` is a floor.** Grants can only relax an `ask` into an `allow`; a
   `builtin` rule can be retuned but never deleted; missing or corrupt policy
   input degrades to the strict table, never to "allow". See
   `runtime/policy/policyConfig.spec.js`.

5. **Fail closed.** An `ask` with no UI, a backgrounded window, a full queue or
   an aborted request is denied immediately. A privilege action whose audit line
   cannot be written does not run. Never turn either into a timeout or a warning.

6. **Every plugin backend runs in its own process — never `require()` one from
   the app process.** Bundled and external alike go through
   `PluginManager._loadOutOfProcess()` → `PluginRuntimeHost.start()` →
   `child_process.fork(child.js, --permission …)`. There is no in-process path and
   no environment switch any more. Break it and
   `pluginHost.spec.js` ("always runs external backends out of process, whatever
   the environment says") fails, followed by `pluginRuntime.spec.js`,
   `pluginSandbox.spec.js` and the e2e `_20`/`_21`/`_22`/`_23`. The consequence to
   keep in mind: `manifest.dependencies` / `manifest.ipc` are **enforced** in the
   child (undeclared module ⇒ `Module "x" is not allowed`; undeclared channel ⇒
   `PLUGIN_CHANNEL_DENIED`), while the network is not restricted at all — plugins
   still run as the same OS user.


---

## Layout

```
back/src/adapter/      ipc · ai · mcp · acp · cli      protocol bridges only
back/src/host/         electron main + preload + plugin loader (the only Electron-aware code)
back/src/runtime/
  execution/           the lifecycle: ingress → decision → approval → result
  policy/              rules, matcher, decide(), grants, approvalQueue
  audit/               auditLog.js — the writers, nothing else
  ops/                 business operations the lifecycle calls
  tools/               shared/ (21 agent tools) · builtin-ai/ (chat tools)
  connectors/          connector registry (plugins register here)
  services/  core/     config, credentials, sessions, proxy, cloud, tunnels
  credentials/         profile resolution, master key
plugins/               one directory per connection type (manifest + back + front)
front/                 Angular renderer
wiki (GitHub)          the reference material (see below)
```

`runtime/` has no Electron dependency and must keep it that way: Electron lives
only under `back/src/host/`.

---

## Commands

```bash
npm run test:main          # backend/unit suite — the one to keep green
node --test back/src/runtime/boundary.spec.js        # a single file
npm start                  # Angular dev server + Electron
npm run test:e2e           # Playwright (needs a built renderer)
npm run mcp / npm run acp  # run the protocol servers headless
```

Probes worth knowing (they show the real audit trail, not a mock):

```bash
YAET_AUDIT_LOG_PATH=/tmp/a.log node back/src/adapter/cli/index.js doctor
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"yaet_profiles","arguments":{}}}' \
  | node back/src/adapter/cli/index.js mcp
```
An allowed agent call writes three lines with one `requestId`
(`ingress → decision → result`); a deny writes two (`ingress → decision`); an
unknown tool writes two (`ingress → result`).

---

## Recipes

**Add an agent tool** — implement the handler in `runtime/tools/shared/`, give it
a verb in `runtime/policy/action.js` (`TOOL_VERBS`), and register it once; MCP,
ACP and the chat all read the same table, so a tool added twice is a bug.

**Add a human action** — put the work in `runtime/ops/`, then either a static IPC
handler or a CLI command. Audit is automatic (`humanExecution`); policy is not
applied to human routes by design.

**Add a policy rule** — it belongs in `runtime/policy/rules.js` (builtin) or in
`~/.yaet/policy.json` (user). Never branch on a tool name inside a handler to
"make it safer"; that is the policy layer's job.

**Add an approval** — call the queue and let it decide; do not pre-check the UI.

---

## Traps

- **Do not add a second way into a tool handler.** If a code path can reach a
  handler without `runTool()`, it has no policy, no audit, and no approval.
- **Do not delete assertions to make a refactor pass.** The tests here encode
  security semantics (line counts, redaction, error codes). Change them only if
  the semantics change, and say why in the commit.
- **`settings.json` is rewritten wholesale by the renderer.** Security config
  lives in `policy.json` for that reason; never move rules back.
- **`YAET_AUDIT_RETENTION_DAYS=0` deletes today's log too** (`age >= retention`).
- **`ctx.projectRequire` is not a boundary — but it is enforced.** It resolves
  npm modules from the project's `node_modules` and refuses anything the manifest
  does not declare, privileged builtins (`child_process`, `net`, `http`, `https`,
  `tls`, `dns`, `dgram`, `worker_threads`) included. The *real* boundary is the
  child process: Node's permission model (`--permission` + `--allow-fs-read` /
  `--allow-fs-write`) plus the missing Electron objects. Declaring a module does
  not contain it, and the network is not restricted at all.
- **Plugin backends are out of process; plugin frontends are sandboxed.** A
  plugin's UI runs in an iframe served from `yaet-plugin://<id>/…` with its own
  origin and reaches main only through `plugins.rpc` (declared channels, crown
  jewels and `privilege` verbs refused). Its backend runs in a child process
  (`child_process.fork`, `--permission`, read list = plugin dir + project
  `node_modules` + runtime + tmp). Installing a plugin is still a trust decision:
  same OS user, network unrestricted, `--allow-addons` only with
  `manifest.nativeDependencies`. Never describe this as "the plugin is
  sandboxed" without those qualifiers.
- **Never call `CryptoJS` (or a cipher) directly.** `runtime/services/cipherFormat.js`
  is the only entry point: `encryptString` / `decryptString` / `rewrapString`.
  New ciphertext is v2 (AES-256-GCM with a wrapped data key); v0 and v1 stay
  readable; an unknown `vN:` prefix must raise `CIPHER_VERSION_UNSUPPORTED`.
  Rotating the master key re-wraps the data key — it must not rewrite payloads.
- **The policy files are machine-local and never synced.** `policy.json` can lower
  the floor and `policy.grants.json` holds approvals given on *this* machine;
  cloud sync has a fixed five-item list and neither is on it
  (`cloudService.spec.js` pins that). Do not "helpfully" add them.
- **`src-protocol/` is legacy naming**; the code is `back/src/`.

---

## Read more

- [Execution Lifecycle](https://github.com/invince/YAET/wiki/execution-lifecycle) — the lifecycle, log format, dispatch points
- [AI Integration](https://github.com/invince/YAET/wiki/AI-Integration) — tool surfaces, why MCP/ACP/chat agree, agent boundaries
- [Plugin Development](https://github.com/invince/YAET/wiki/plugin-development) — writing a connector plugin
- [Headless CLI](https://github.com/invince/YAET/wiki/headless-cli) — CLI/scripting surface and its guarantees
- `CHANGELOG.md` — what changed and why, per release
- [Plugin Runtime Performance](https://github.com/invince/YAET/wiki/plugin-runtime-performance) — child-process runtime perf baseline/gate
