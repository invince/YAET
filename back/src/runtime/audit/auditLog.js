/**
 * Unified audit trail for every agent tool call.
 *
 * A request is a chain of JSON lines sharing one `requestId`:
 *
 *   ingress   written before the handler runs (write-ahead). Records what the
 *             agent asked for: caller, tool, sanitized+truncated args, target.
 *   decision  written after the policy decides, before execution. Records
 *             allow / deny / ask, the rule id and the reason.
 *   result    written when the handler returns or throws. Records ok,
 *             exitCode, errorCode and duration.
 *
 * A `deny` intentionally has only ingress + decision. An ingress without a
 * result is the evidence that the process died (kill -9 / OOM / disconnect).
 *
 * Files rotate daily: `audit-YYYY-MM-DD.log`, keeping `auditRetentionDays`
 * (default 14, env YAET_AUDIT_RETENTION_DAYS). Credential fields are scrubbed
 * before anything is written.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAppConfigPath } = require('../services/envConfig');

const MAX_ARGS_BYTES = 8 * 1024;
const DEFAULT_RETENTION_DAYS = 14;
const SENSITIVE_KEY = /password|passphrase|privatekey|secret|token|masterkey|credential|apikey|api_key|sudo_password|auth/i;
const DAY_MS = 24 * 60 * 60 * 1000;

let consecutiveFailures = 0;
let lastCleanupAt = 0;

function auditLogDir() {
  return process.env.YAET_AUDIT_LOG_DIR || getAppConfigPath();
}

function dayStamp(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function auditLogPath(now = new Date()) {
  const override = process.env.YAET_AUDIT_LOG_PATH;
  if (override) return override;
  return path.join(auditLogDir(), `audit-${dayStamp(now)}.log`);
}

function retentionDays() {
  const n = Number(process.env.YAET_AUDIT_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETENTION_DAYS;
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(String(key || ''));
}

function scrubCommand(command) {
  if (command == null) return null;
  let cmd = String(command);
  // Redact common inline credential patterns in commands.
  cmd = cmd.replace(/(password|passphrase|token|secret|api[_-]?key)\s*[=:]\s*('[^']*'|"[^"]*"|\S+)/ig, '$1=[REDACTED]');
  cmd = cmd.replace(/(--(?:password|passphrase|token|secret|api[_-]?key)(?:=|\s+))('[^']*'|"[^"]*"|\S+)/ig, '$1[REDACTED]');
  cmd = cmd.replace(/(\bsshpass\b[^|;&\n]*?\s-p\s*)('[^']*'|"[^"]*"|\S+)/ig, '$1[REDACTED]');
  cmd = cmd.replace(/(https?:\/\/)([^/\s:@]+):([^@\s/]+)@/ig, '$1[REDACTED]:[REDACTED]@');
  return cmd;
}

function scrubValue(value, seen = new WeakSet()) {
  if (value == null) return value;
  if (typeof value === 'string') return scrubCommand(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSensitiveKey(k) ? '[REDACTED]' : scrubValue(v, seen);
  }
  return out;
}

function prepareArgs(args) {
  let scrubbed;
  if (args && typeof args === 'object') scrubbed = scrubValue(args);
  else if (typeof args === 'string') scrubbed = scrubCommand(args);
  else scrubbed = args == null ? null : args;

  let json;
  try { json = JSON.stringify(scrubbed); } catch { json = '"[unserializable]"'; }
  const argsBytes = Buffer.byteLength(json || '');
  if (argsBytes <= MAX_ARGS_BYTES) {
    return { args: scrubbed, argsTruncated: false, argsBytes };
  }
  return { args: json.slice(0, MAX_ARGS_BYTES), argsTruncated: true, argsBytes };
}

function resolveTarget(args) {
  if (!args || typeof args !== 'object') return null;
  const profile = args.profileId || args.profileName || args.profile || null;
  const host = args.host || args.hostname || null;
  const port = args.port;
  if (profile && host) return `${profile}@${host}${port ? ':' + port : ''}`;
  if (profile) return String(profile);
  if (host) return `${host}${port ? ':' + port : ''}`;
  if (args.uri) return String(args.uri);
  if (args.path || args.filePath || args.remotePath || args.localPath) {
    return String(args.path || args.filePath || args.remotePath || args.localPath);
  }
  if (args.cwd) return String(args.cwd);
  if (args.tunnelId) return `tunnel:${args.tunnelId}`;
  if (args.pid != null) return `pid:${args.pid}`;
  if (args.sessionId) return `session:${args.sessionId}`;
  return 'local';
}

function resolveCommand(args) {
  if (!args || typeof args !== 'object') return null;
  if (args.command != null) return scrubCommand(args.command);
  if (args.commands != null) return scrubCommand(Array.isArray(args.commands) ? args.commands.join(' && ') : args.commands);
  return null;
}

function resolveExitCode(result, error) {
  if (result && Object.prototype.hasOwnProperty.call(result, 'exitCode')) return result.exitCode;
  if (error && Object.prototype.hasOwnProperty.call(error, 'exitCode')) return error.exitCode;
  return null;
}

function resolveOk(result, error) {
  if (error) return false;
  if (!result || typeof result !== 'object') return true;
  if (typeof result.ok === 'boolean') return result.ok;
  if (result.isError === true) return false;
  return true;
}

function cleanupOldLogs(dir = auditLogDir(), retention = retentionDays(), now = new Date()) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  for (const name of entries) {
    const m = /^audit-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(name);
    if (!m) continue;
    const fileDay = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    const ageDays = Math.floor((today - fileDay) / DAY_MS);
    if (ageDays >= retention) {
      try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* ignore */ }
    }
  }
}

function maybeCleanup(now = new Date(), dir = auditLogDir()) {
  const t = now.getTime();
  if (t - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = t;
  cleanupOldLogs(dir, retentionDays(), now);
}

function appendLine(file, line, now = new Date()) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  maybeCleanup(now, dir);
  fs.appendFileSync(file, line + '\n', 'utf8');
}

/**
 * Write one audit entry. Returns true on success (or when auditing is
 * disabled), false when the write failed. Never throws.
 */
function writeEntry(entry, now = new Date()) {
  if (process.env.YAET_AUDIT_LOG_DISABLE === '1') return true;
  try {
    appendLine(auditLogPath(now), JSON.stringify(entry), now);
    consecutiveFailures = 0;
    return true;
  } catch (err) {
    consecutiveFailures += 1;
    try {
      if (entry && entry.effect === 'privilege') {
        console.error(`[audit] privilege entry write failed (${consecutiveFailures}x): ${err.message}`);
      }
    } catch { /* ignore */ }
    return false;
  }
}

function newRequestId() {
  return `req_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function baseEntry(phase, fields) {
  const entry = { ts: new Date().toISOString(), phase };
  for (const [k, v] of Object.entries(fields || {})) {
    if (v !== undefined) entry[k] = v;
  }
  return entry;
}

function recordIngress({ requestId, caller, agent, tool, args, target, verb, effect, ts, parentRequestId } = {}) {
  const prepared = prepareArgs(args);
  const entry = baseEntry('ingress', {
    requestId,
    parentRequestId,
    caller,
    agent,
    tool: tool == null ? null : String(tool),
    verb,
    effect,
    target: target !== undefined ? target : resolveTarget(args),
    args: prepared.args,
    argsTruncated: prepared.argsTruncated,
    argsBytes: prepared.argsTruncated ? prepared.argsBytes : undefined,
    ts,
  });
  if (ts) entry.ts = ts;
  return writeEntry(entry);
}

function recordDecision({ requestId, parentRequestId, caller, agent, tool, decision, policyId, reason, verb, effect, target, args } = {}) {
  const entry = baseEntry('decision', {
    requestId,
    parentRequestId,
    caller,
    agent,
    tool,
    decision,
    policyId,
    reason,
    verb,
    effect,
    target,
    ...(args !== undefined ? { args: prepareArgs(args).args } : {}),
  });
  return writeEntry(entry);
}

/**
 * The human-in-the-loop step. Without this line the trail can say "we asked"
 * (decision: ask) and "what happened" (result), but never *who answered and
 * when* — and a human refusal is indistinguishable from a policy refusal.
 *
 * `decision` is one of granted | denied | expired | cancelled; `via` says which
 * mechanism answered (ui | ui-allow | headless-allow).
 */
function recordApproval({ requestId, parentRequestId, caller, agent, tool, decision, via, reason, policyId, verb, effect, target } = {}) {
  return writeEntry(baseEntry('approval', {
    requestId,
    parentRequestId,
    caller,
    agent,
    tool,
    decision,
    via,
    reason,
    policyId,
    verb,
    effect,
    target,
  }));
}

/**
 * A plugin asked the host for a channel/capability it is not entitled to and
 * the host refused. There is no agent requestId to correlate with (the plugin
 * child / iframe is the caller), so the entry is a standalone decision line
 * keyed by caller `plugin:<id>` — the same caller installIpcAudit uses for
 * plugins.rpc — carrying the refusal code as policyId and the requested
 * channel/capability name in args. Payload is never included.
 */
function recordCapabilityDeny({ pluginId, surface, name, code, message } = {}) {
  const id = String(pluginId || 'unknown');
  return recordDecision({
    caller: `plugin:${id}`,
    tool: `plugin:${id}`,
    decision: 'deny',
    policyId: String(code || 'PLUGIN_CHANNEL_DENIED'),
    reason: message ? String(message) : undefined,
    verb: surface ? String(surface) : undefined,
    target: id,
    args: { name: name == null ? null : String(name) },
  });
}

function recordResult({ requestId, parentRequestId, caller, agent, tool, ok, exitCode, errorCode, durationMs } = {}) {
  return writeEntry(baseEntry('result', {
    requestId,
    parentRequestId,
    caller,
    agent,
    tool,
    ok,
    exitCode,
    errorCode,
    durationMs,
  }));
}

function getAuditHealth() {
  return { consecutiveFailures };
}

/**
 * Legacy single-line writer kept for callers that are not policy-wrapped and
 * for the old-format parser. New code should use the phase writers above.
 */
function auditToolCall({ tool, args, result, error }) {
  if (process.env.YAET_AUDIT_LOG_DISABLE === '1') return;
  try {
    const entry = {
      ts: new Date().toISOString(),
      tool: String(tool || ''),
      target: resolveTarget(args),
      command: resolveCommand(args),
      exitCode: resolveExitCode(result, error),
      ok: resolveOk(result, error),
    };
    appendLine(auditLogPath(), JSON.stringify(entry));
  } catch {
    // Audit logging must never break tool execution.
  }
}

module.exports = {
  auditToolCall,
  auditLogPath,
  auditLogDir,
  dayStamp,
  scrubValue,
  scrubCommand,
  resolveTarget,
  resolveCommand,
  resolveExitCode,
  resolveOk,
  prepareArgs,
  cleanupOldLogs,
  writeEntry,
  newRequestId,
  recordIngress,
  recordDecision,
  recordResult,
  recordApproval,
  recordCapabilityDeny,
  getAuditHealth,
  MAX_ARGS_BYTES,
  MAX_BYTES: MAX_ARGS_BYTES,
  DEFAULT_RETENTION_DAYS,
  _private: { isSensitiveKey, retentionDays, maybeCleanup, appendLine },
};