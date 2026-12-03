/**
 * Unified audit log for MCP/ACP tool execution.
 *
 * One place covers all tools: both MCPServer and ACPServer call `auditToolCall`
 * after each tool handler completes (or throws). Writes JSON lines to
 * <appConfigPath>/audit.log with {ts, tool, target, command, exitCode, ok}.
 *
 * Credential fields are scrubbed before logging. File rotates at 10MB
 * (current -> audit.log.1, single backup).
 */
const fs = require('fs');
const path = require('path');
const { getAppConfigPath } = require('../../src-electron/services/envConfig');

const MAX_BYTES = 10 * 1024 * 1024;
const SENSITIVE_KEY = /password|passphrase|privatekey|secret|token|masterkey|credential|apikey|api_key|sudo_password|auth/i;

function auditLogPath() {
  const override = process.env.YAET_AUDIT_LOG_PATH;
  if (override) return override;
  return path.join(getAppConfigPath(), 'audit.log');
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(String(key || ''));
}

function scrubValue(value, seen = new WeakSet()) {
  if (value == null) return value;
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

function rotateIfNeeded(file) {
  try {
    const st = fs.statSync(file);
    if (st.size < MAX_BYTES) return;
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    return;
  }
  const rotated = `${file}.1`;
  try { fs.rmSync(rotated, { force: true }); } catch { /* ignore */ }
  try { fs.renameSync(file, rotated); } catch { /* ignore */ }
}

function appendLine(file, line) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  rotateIfNeeded(file);
  fs.appendFileSync(file, line + '\n', 'utf8');
}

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
  scrubValue,
  scrubCommand,
  resolveTarget,
  resolveCommand,
  resolveExitCode,
  resolveOk,
  MAX_BYTES,
  _private: { isSensitiveKey, rotateIfNeeded },
};
