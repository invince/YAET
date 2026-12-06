# Phase 4: Command Approval Gate

> Require user consent before the AI executes sensitive commands, preventing accidental or malicious destructive operations.
> Last updated: 2026-09-05
>
> **命名说明**：本文件原为 `_4_security.md`，2026-12-05 重命名为 `_4_approval-gate.md`。它描述的是**内置 AI 的 Phase 4 审批门实现**（ApprovalManager / banner / IPC），不是 YAET 的整体安全模型；跨 adapter 的执行策略（policy / 审计 / grant）见 issue #275–#280。
>
> **Historical design record — not a description of the current tree.** Written when the built-in chat's approval gate was designed. Two things have since changed: every agent call (built-in AI, MCP, ACP) now passes the shared execution policy and writes the audit trail, and the "Future" item *Audit log* exists. The single approval queue for all surfaces shipped in **#277** (`runtime/policy/approvalQueue.js`); `runtime/core/approvalManager.js` is now only the command-rule bridge, and MCP/ACP `ask` verdicts still fail closed to `deny` when no UI is present. Current contract: [AI-Integration.md](../AI-Integration.md) and [execution-lifecycle.md](../execution-lifecycle.md).

---

## Problem

The AI has access to tools that can:
- **Modify/delete files**: `rm`, `dd`, `format`, `mkfs`
- **Install/remove software**: `apt`, `pip`, `npm`, `pacman`
- **Modify system state**: `shutdown`, `reboot`, `systemctl`
- **Escalate privileges**: `sudo`, `su`, `chmod 777`
- **Access network**: `curl`, `wget`, `ssh`

A single mistaken or hallucinated command could cause data loss or system damage. Currently every `terminal_open`, `local_execute`, and `session_write` call executes immediately without user oversight.

---

## Solution: Approval Queue

When the AI calls a command tool, the system intercepts it if it matches sensitivity rules, queues it for approval, and waits for the user to approve or reject before executing.

### Flow

```
AI calls terminal_open / local_execute / session_write
  │
  ├── (mode: "off") → execute immediately (current behavior)
  │
  ├── (mode: "all") → enqueue for approval
  │     │
  │     └── IPC: 'ai.command-pending' → UI shows approval banner
  │           │
  │           ├── [Approve] → IPC back → executeTool runs
  │           ├── [Reject]  → IPC back → error returned to AI
  │           └── [Timeout] → auto-reject after 60s
  │
  └── (mode: "auto") → check against dangerous lists
        │
        ├── matches? → enqueue for approval (same as "all")
        └── no match → execute immediately
```

### IPC Channels

| Channel | Direction | Payload |
|---|---|---|
| `ai.command-pending` | main → renderer | `{ requestId, toolName, args, preview }` |
| `ai.command-approved` | renderer → main | `{ requestId }` |
| `ai.command-rejected` | renderer → main | `{ requestId }` |

### Main Process Changes

- New `ApprovalManager` class managing the pending queue
- `executeTool()` checks with `ApprovalManager` before executing
- Async wait mechanism: `executeTool` awaits on a Promise that resolves when user approves/rejects
- Timeout: auto-reject after 60 seconds, resolves with error

---

## Sensitivity Rules

Configurable in `settings.json`:

```json
{
  "ai": {
    "safetyRules": {
      "mode": "auto",
      "dangerousCommands": [
        "rm", "dd", "shutdown", "reboot", "mkfs",
        "fdisk", "format", "sudo", "su", "passwd",
        "kill", "pkill", "systemctl"
      ],
      "dangerousPatterns": [
        "rm\\s+-rf\\s+/",
        ">\\s*/dev/sd",
        "dd\\s+if=",
        "chmod\\s+777",
        "chown\\s+[^:]+:",
        "wget\\s+http.*\\|\\s*bash",
        "curl\\s+http.*\\|\\s*bash"
      ]
    }
  }
}
```

### Modes

| Mode | Behavior | Use Case |
|---|---|---|
| `auto` | Intercept only commands matching dangerous lists | Production |
| `all` | Intercept every approval-gated tool call (`terminal_open`, `local_execute`, `session_write`, destructive file tools) | Maximum security |
| `off` | Never intercept (current behavior) | Development / trusted AI |

---

## UI Component: ApprovalBanner

A non-modal banner that slides in from the top of the chat panel.

### Layout

```
┌─────────────────────────────────────────────────────┐
│ ⚠️  AI wants to execute: rm -rf /tmp/cache          │
│                                  [Approve] [Reject]  │
│                                  auto-reject in 45s  │
└─────────────────────────────────────────────────────┘
```

### Behavior

- **Non-blocking**: user can continue typing while banner is visible
- **Stacking**: multiple pending commands stack vertically
- **Timeout**: countdown displayed, auto-reject at 0
- **Edit** (future): click command text to edit before approving
- **Remember** (future): "Always approve this command" checkbox

---

## Integration Points

### executeTool

```js
async function executeTool(runtime, toolName, args) {
  if (SENSITIVE_TOOLS.includes(toolName) && runtime?.approvalManager) {
    const result = await runtime.approvalManager.request(toolName, args);
    if (!result.approved) {
      return { error: `Command rejected: ${result.reason}` };
    }
  }
  // ... existing execution logic
}
```

`SENSITIVE_TOOLS = ['local_execute', 'session_write', 'terminal_open']` plus `DESTRUCTIVE_FILE_TOOL_SUFFIX` (`_write_file|_delete_files|_rename_file|_copy_files|_move_files|_create_folder|_download_file`) — all defined in `toolDefinitions.js`.

### functionLoop

No changes needed — `executeTool` already returns the result or throws. The await on approval is transparent to the loop.

### Settings

`safetyRules` is **backend-only** — not exposed in the Angular frontend domain model. `ApprovalManager` reads from `settings.json?.ai?.safetyRules` or falls back to hardcoded defaults:

```js
const DEFAULT_DANGEROUS_COMMANDS = ['rm', 'dd', 'shutdown', 'reboot', 'mkfs',
  'fdisk', 'format', 'sudo', 'su', 'passwd', 'kill', 'pkill', 'systemctl'];
const DEFAULT_DANGEROUS_PATTERNS = ['rm\\s+-rf\\s+/', '>\\s*/dev/sd',
  'dd\\s+if=', 'chmod\\s+777', 'chown\\s+[^:]+:',
  'wget\\s+http.*\\|\\s*bash', 'curl\\s+http.*\\|\\s*bash'];
```

### Auto-Reject on Chat Switch

When user switches AI chat, creates a new chat, or closes the chat panel while an approval is pending:

1. `clearToolProgress()` calls `electronService.rejectCommand(requestId)` → backend resolves pending approval with `{ approved: false }`
2. `NotificationService.info('Command rejected')` shows a snackbar at the bottom
3. Backend `ApprovalManager` pending Promise resolves, tool call returns error to AI, function loop continues

This prevents dangling approval requests when the user navigates away.

---

## Progress

| Component | Status |
|---|---|
| `ApprovalManager` class | ✅ Implemented |
| Approval check in `executeTool` | ✅ Implemented |
| `ai.command-pending` / `ai.command-approved` / `ai.command-rejected` IPC channels | ✅ Implemented |
| Approval banner in chat UI | ✅ Implemented |
| Approval modes (`auto` / `all` / `off`) | ✅ Implemented |
| Dangerous commands list | ✅ Implemented |
| Dangerous patterns (regex) | ✅ Implemented |
| 60s timeout auto-reject | ✅ Implemented |
| `safetyRules` backend-only (no frontend model) | ✅ Implemented |
| Default rules hardcoded in `ApprovalManager` | ✅ Implemented |
| Auto-reject on chat switch / new / close | ✅ Implemented |
| Notification on auto-reject | ✅ Implemented |
| Preload channel allowlist fix (approved/rejected in SEND) | ✅ Implemented |
| `terminal_execute` retired; `terminal_open` added to `SENSITIVE_TOOLS` | ✅ Implemented |
| Session-level access control in `session_list`/`session_read` | ✅ Implemented (Phase 2) |

### Future

- **Per-session trust**: approve once for the same command in a session
- **Edit command**: user edits the command parameters before approval
- **Audit log**: all approved/rejected commands logged with timestamp
- **Learning mode**: AI learns which commands need approval based on user behavior
- **Rate limiting**: prevent AI from spamming approval requests
