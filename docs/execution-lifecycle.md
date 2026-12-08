# Execution, Policy and Audit

How one request becomes an audited, policy-checked operation — and where to change it.

This is the reference for `runtime/execution/`. It describes the code as it is on
`master-2027`; if you find a mismatch, the code wins and this file is the bug.

---

## 1. The one-line model

> **Adapters declare intent. Execution owns the lifecycle. Policy decides.
> Approval authorizes. Audit records. Ops performs.**

Five entry points turn a name plus arguments into work. All five call the same
lifecycle; none of them writes policy or audit code of its own.

```mermaid
flowchart TB
    subgraph agent["Agent routes"]
        MCP["MCP · stdio"]
        ACP["ACP · 2 dispatch sites"]
        AI["AI · chat"]
    end
    subgraph human["Human routes"]
        IPC["IPC · 48 static handlers + plugin routes"]
        CLI["CLI · 5 commands"]
    end
    MCP --> RUN["execution/toolRunner · runTool()"]
    ACP --> RUN
    AI --> RUN
    RUN --> AGENT["AgentExecution\ningress → policy decision\napproval on ask → result"]
    IPC --> HUMAN["execution/entries · ipc / cli"]
    CLI --> HUMAN
    HUMAN --> HUMANN["HumanExecution\ningress → result\n(no policy, no approval)"]
    AGENT --> OPS["runtime/ops"]
    HUMANN --> OPS
    OPS --> CONN["connectors · plugin IPC channels"]
    CONN -->|"declared channel → plugins.rpc"| CHILD["plugin child process · one per plugin<br/>child_process.fork(--permission)<br/>backend: require() → createRoutes(context)"]
```

### Plugin backends sit one process below this picture

Every plugin backend — bundled and external alike — runs in a child process of
its own, forked by the app (`runtime/core/pluginRuntime/host.js`). The lifecycle
above does not change; what changes is *where the work finally runs*:

| who | does what |
|---|---|
| `PluginManager.loadAll()` (`core/pluginHost.js`) | decides which plugins load; there is no in-process path and no env switch (`pluginHost.spec.js`: "always runs external backends out of process, whatever the environment says") |
| `PluginRuntimeHost.start()` | forks `child.js` with `--permission` + the `--allow-fs-*` list from `sandbox.js`, sends `{t:'init'}` with the manifest, and waits **10 s** for `{t:'ready'}` — otherwise `PLUGIN_RUNTIME_TIMEOUT` and `SIGKILL` |
| the child | builds the capability context, `require()`s the backend, calls `createRoutes(ctx)`; IPC calls and capability requests are posted to the app process and answered there |
| the app process (`host.js`) | registers the real `ipcMain` handler per declared channel, runs the audit wrapper, enforces `PLUGIN_CHANNEL_DENIED` / `PLUGIN_CHANNEL_TAKEN` |
| `stop()` | sends `{t:'shutdown'}`, waits **2 s**, then `SIGKILL`; then drops its channels, express bridge, connector bridge, terminals and sessions |
| `_onExit()` (a crash) | logs `<id> exited: <code>` as an error (info if the shutdown was ours), rejects every in-flight call with `PLUGIN_RUNTIME_EXITED`, releases its terminals (`releaseAllFor`) and unregisters its sessions, so the UI sees a failure rather than a frozen pane |

Consequence for the log format: an agent/MCP call that ends up in a plugin still
writes its three audit lines in the app process (`caller: "plugin"` / `"ipc"`,
verb often `unknown`); the child never writes audit lines itself, because it has
no `runtime/audit` in reach.


---

## 2. Why two runners and not one

`AgentExecution` and `HumanExecution` share the audit step and differ in exactly
two steps:

| Step | AgentExecution | HumanExecution |
|---|---|---|
| ingress (write-ahead audit) | yes | yes |
| policy decision | **yes** | no |
| approval (`ask` → user) | **yes** (if a channel exists) | no |
| result / error | yes | yes |
| privilege actions refuse to run unaudited | yes | yes |

A human clicking a menu item or running `yaet known-hosts pin` **is** the
principal — subjecting them to the agent rules would be nonsense. They are still
recorded. That is why there are two explicit entrances (`agentExecution.run`,
`humanExecution.run`) and not one function with `policy: false`: the security
difference must be visible at the call site, not hidden in a boolean.

---

## 3. Entry points and where they hand over

### Agent routes

| Route | Dispatch site | Hands over with |
|---|---|---|
| MCP (stdio) | `adapter/mcp/server.js` → `_handleToolCall` | `runTool({name, args, source:'mcp'})` |
| ACP `tools/call` | `adapter/acp/server.js` | `runTool({..., source:'acp'})` |
| ACP `session/prompt` | `adapter/acp/server.js` | same, with `{prompt, sessionId, model}` |
| Built-in AI Chat | `adapter/ai/toolDefinitions.js` → `executeTool` | `runTool({..., source:'ai', agent:'ai', env})` |

`runtime/execution/toolRunner.js` builds the context and calls
`agentExecution.run()`. **A tool handler is only reachable from inside
`execute`**, so a new tool cannot be added "outside" the lifecycle — there is no
second call path to forget.

Unknown tool / malformed JSON-RPC still leave evidence:
`recordUnknownTool()` writes `ingress + result(UNKNOWN_TOOL)`,
`recordParseError()` writes a single `ingress` (a parse error never produced a
result, and that asymmetry is the point).

### Human routes

| Route | Dispatch site | Hands over with |
|---|---|---|
| Electron IPC | `runtime/execution/entries/ipc.js` → `installIpcAudit` wraps `ipcMain.handle` / `ipcMain.on` once at boot (`host/electron/electronMain.js`) | `humanExecution.run({..., source: channel caller})` |
| CLI | `runtime/execution/entries/cli.js` → `runAuditedCommand` | `humanExecution.run({..., source:'cli'})` |

The IPC wrapper is a **registration-layer backstop**, not a policy patch: there
are ~74 registration sites plus plugin channels, and a per-handler `run()`
would mean "forget one = no evidence". `entries/coverage.spec.js` boots a fake
`ipcMain`, requires every `adapter/ipc/**` module, runs its `init*`, and asserts
that every channel that actually registered is classified in the verb table.
Exceptions are three hard-coded noisy channels: `terminal.input`,
`terminal.resize`, `log`.

---

## 4. The lifecycle step by step (agent)

Files: `runtime/execution/{decision,audit,agent,human,result,context}.js`.

```
1  context        createContext({source, actor, toolName})
                  requestId = newRequestId(); parentRequestId = currentRequestId()
                  (AsyncLocalStorage — an execution started inside another one
                   records who spawned it)

2  derive action  deriveAction({tool, args, source})
                  → createAction() looks the tool up in TOOL_VERBS / ENTRY_VERBS
                  → {tool, verb, effect, target, resource}
                  A caller can NOT relabel a privilege tool as a read: the
                  tables in runtime/policy/action.js are the only source.

3  ingress        audit.ingress()      ← written BEFORE anything else happens
                  {phase:'ingress', requestId, parentRequestId?, caller, agent?,
                   tool, verb, effect, target, args, argsTruncated}

4  decision       decide({action, rules, env}) → policy/decide.js (pure)
                  → {decision: allow|deny|ask, policyId, reason}

5  decision line  audit.decision()     ← includes policyId + reason
                  DENY STOPS HERE. A denied call has ingress + decision and no
                  result, so "an ingress without a result" keeps meaning "this
                  execution died mid-flight".

6  fail-closed    if the audit write failed AND the action is privilege
                  → deny with policyId 'audit-unavailable', execute never runs

7  approval       only when decision === 'ask'
                  context.approval(action, verdict) → boolean
                  no approval channel (headless) → deny immediately, never wait

8  execute        execute()  ← the actual tool handler / op call

9  result         audit.result()  {ok, exitCode?, errorCode?, durationMs}
                  a thrown error is recorded as ok:false with errorCode, then
                  re-thrown so the caller keeps its own error handling
```

### Human lifecycle

Same shape without steps 4–7: `ingress → execute → result`. Privilege is still
fail-closed on a missing audit line (throws `AUDIT_UNAVAILABLE` before executing).

---

## 5. What a log line looks like

One JSON object per line, `audit-YYYY-MM-DD.log` in the YAET config dir
(`~/.yaet`, `~/.yaet-debug` in development), rotated daily, kept 14 days
(`YAET_AUDIT_RETENTION_DAYS`). Careful: `0` is **not** "disable pruning" — the
pruner deletes any file whose age is `>= retention`, so `0` removes today's file
too. To stop auditing entirely use `YAET_AUDIT_LOG_DISABLE=1`.

Allowed call (3 lines, one `requestId`):

```json
{"ts":"…","phase":"ingress","requestId":"req_mx…","caller":"mcp","tool":"ssh_execute","verb":"exec","effect":"exec","target":"remote","args":{"profileId":"dgx","command":"uptime"}}
{"ts":"…","phase":"decision","requestId":"req_mx…","caller":"mcp","tool":"ssh_execute","decision":"allow","policyId":"default-allow","reason":"No policy rule matched.","verb":"exec","effect":"exec","target":"remote"}
{"ts":"…","phase":"result","requestId":"req_mx…","caller":"mcp","tool":"ssh_execute","ok":true,"exitCode":0,"durationMs":212}
```

Denied call (2 lines, **no result on purpose**):

```json
{"ts":"…","phase":"ingress","requestId":"req_my…","caller":"mcp","tool":"local_execute","verb":"exec","effect":"exec","target":"local","args":{"command":"rm -rf /tmp/x"}}
{"ts":"…","phase":"decision","requestId":"req_my…","caller":"mcp","tool":"local_execute","decision":"deny","policyId":"deny-exec-dangerous-command","reason":"The command matches the dangerous-command rules.","verb":"exec","effect":"exec","target":"local"}
```

Human action that triggers agent work (correlation via `parentRequestId`):

```json
{"phase":"ingress","requestId":"req_AAA","caller":"ipc","tool":"ai.send-chat", …}
{"phase":"ingress","requestId":"req_BBB","parentRequestId":"req_AAA","caller":"ai","agent":"ai","tool":"local_execute", …}
```

### Field meanings

| Field | Notes |
|---|---|
| `phase` | `ingress` / `decision` / `result` |
| `requestId` | shared by the phases of one execution |
| `parentRequestId` | present only when this execution was started inside another |
| `caller` | `mcp` / `acp` / `ai` / `ipc` / `plugin` / `cli` |
| `agent` | only when the caller knows an agent identity (`ai`); never invented |
| `tool` | tool name, IPC channel, or `cli:<subcommand>` |
| `verb` / `effect` | derived from the tables; `effect` drives fail-closed |
| `target` | coarse, from the payload (`profileId`, host, path, or `local`/`remote`) |
| `args` | scrubbed + truncated to 8 KiB, with `argsTruncated` when cut |
| `policyId` / `reason` | decision phase only |
| `ok` / `exitCode` / `errorCode` / `durationMs` | result phase only |

### What is never written

- Credential channels (`masterkey.*`, `crypto.*`, `secrets.*`, `get-api-token`,
  `setting.backup`) record `args: "[REDACTED]"` and the channel name as `target`.
  A bare-string password cannot be pattern-scrubbed, so it is dropped wholesale.
- Any field whose name matches password/token/secret/privateKey/credential is
  replaced by `[REDACTED]` at any depth; inline `--password=«redacted-secret» `password=…`,
  `sshpass -p …` and `https://user:pass@` patterns are scrubbed in strings.
- `terminal.input` / `terminal.resize` / `log` are not audited at all (they would
  drown the file).

Env overrides for tests and operators: `YAET_AUDIT_LOG_PATH` (exact file),
`YAET_AUDIT_LOG_DIR` (directory), `YAET_AUDIT_LOG_DISABLE=1`,
`YAET_AUDIT_RETENTION_DAYS`.

---

## 6. Where "is this action privileged" comes from

One table, no per-entry-point lists:

```
runtime/policy/action.js
  TOOL_VERBS   48 tool names        → verb     (21 shared + AI aliases)
  ENTRY_VERBS  68 human entry names → verb     (masterkey.change, cli:upgrade, …)
  EFFECT_BY_VERB  verb → effect              (25 verbs, 7 effects)
```

`effect` is derived, never passed in: 25 verbs collapse to
`exec | privilege | read | write | destructive | session | unknown`.

Consequences worth knowing:

- Adding an IPC channel without a table entry makes `entries/coverage.spec.js` fail
  and prints the channel name. That is deliberate; do not "fix" it by loosening
  the test.
- Trusting a host key (`known-hosts.add/import/remove`) and the agent tool
  `yaet_known_hosts` are both `privilege`: accepting a host key is consent for
  every future connection to that host.

---

## 7. Changing the lifecycle

Adding a step (grants, TTL, a second confirmation, a rate limit) is a change to
`runtime/execution/*` **only**:

```
decision.js   what to decide (action derivation, gates)
audit.js      what to record (three writers, one envelope)
agent.js      the agent order of steps          (67 lines)
human.js      the human order of steps          (38 lines)
result.js     how a finish is classified + recorded, shared by both
context.js    identity, requestId, parentRequestId, async-local propagation
toolRunner.js the dispatch bridge (runTool + boundary records)
```

Rules of the house:

1. **Do not wrap tool collections.** The lifecycle runs at the dispatch point.
   A wrapper hides the lifecycle inside a plain-looking handler and creates a
   second way in; both were tried and removed.
2. **Do not relabel effects.** Anything that needs a verb goes in the tables.
3. **Do not swallow a failed audit write for `privilege`.** Fail closed.
4. **Do not add a `decision` line to the human path.** Nothing was decided; the
   person acted.
5. **Keep deny at two lines.** It is the only signal that distinguishes
   "refused" from "crashed".

---

## 8. How to verify

```bash
cd back/..                      # repo root

node --test back/src/runtime/execution/*.spec.js      # lifecycle unit tests
node --test back/src/runtime/audit/*.spec.js          # audit writers
node --test back/src/runtime/execution/entries/*.spec.js  # IPC/CLI entries + coverage
node --test back/src/runtime/boundary.spec.js         # layering guards

unset YAET_AUDIT_LOG_PATH YAET_AUDIT_LOG_DIR YAET_HOME
npm run test:main                                     # everything (645 today)
```

Layering guards enforced by `boundary.spec.js`:

```
runtime/**         no electron / host / adapter / plugins imports
runtime/ops/**     no execution / policy / audit imports
adapter/**         no runtime/audit imports (IPC/CLI entry helpers live in runtime/execution/entries)
```

End-to-end probes (no Electron needed):

```bash
export YAET_AUDIT_LOG_PATH=/tmp/probe.log
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"yaet_profiles","arguments":{}}}' \
| node back/src/adapter/cli/index.js mcp >/dev/null
cat /tmp/probe.log        # expect ingress + decision(allow) + result
```

Expect: allowed tool = 3 lines; dangerous command = 2 lines (no result); unknown
tool = 2 lines ending in `UNKNOWN_TOOL`.

This probe is codified (and extended to ACP plus the malformed-line case) in
`test/integration/protocol/agentStdio.integration.spec.js`: it drives the real
stdio subprocess and asserts both the JSON-RPC response and the audit lines.

---

## 9. Known gaps (tracked)

- **#279** — UI to review and revoke the persistent grants written to
  `~/.yaet/policy.grants.json`.
- **#312** — no performance baseline or gate for the child-process runtime
  (terminal throughput, VNC frame latency, reconnect after a crash). The
  isolation work is done; the cost of it is not measured yet.
- Plugin channels audit as verb `unknown` unless they are listed in
  `ENTRY_VERBS`, so an effect-aware decision is unavailable for them (see §1).
