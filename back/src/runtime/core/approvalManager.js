const {
  DEFAULT_DANGEROUS_COMMANDS,
  DEFAULT_DANGEROUS_PATTERNS,
  sanitizeCommandRules,
  isDangerousCommand,
} = require('../policy/command');

// The interactive "ask the user" layer. The execution policy (runtime/policy)
// decides deny/allow first; this manager only prompts for what policy let
// through, so the Phase-A UI keeps its ask semantics.
class ApprovalManager {
  constructor(log, getSettings) {
    this.log = log;
    this.getSettings = getSettings;
    this._pending = new Map();
    this._broadcast = null;
  }

  setBroadcast(fn) {
    this._broadcast = fn;
  }

  _getRules() {
    const fromSettings = this.getSettings?.()?.ai?.safetyRules;
    const raw = fromSettings || { mode: 'auto', dangerousCommands: DEFAULT_DANGEROUS_COMMANDS, dangerousPatterns: DEFAULT_DANGEROUS_PATTERNS };
    return sanitizeCommandRules(raw, this.log);
  }

  async request(toolName, args) {
    const rules = this._getRules();
    const mode = rules.mode || 'auto';
    const dangerous = this._isDangerous(toolName, args, rules);
    this.log.info(`ApprovalManager.request: tool=${toolName} mode=${mode} dangerous=${dangerous} cmd="${args.command || args.input || ''}"`);
    if (mode === 'off') return { approved: true };
    if (mode === 'auto' && !dangerous) {
      return { approved: true };
    }

    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        resolve({ approved: false, reason: 'Approval timeout (60s)' });
      }, 60000);
      this._pending.set(requestId, { resolve, timer });
      if (this._broadcast) {
        this._broadcast(requestId, toolName, args);
      }
    });
  }

  resolve(requestId, approved) {
    const entry = this._pending.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this._pending.delete(requestId);
    entry.resolve({ approved, reason: approved ? null : 'Rejected by user' });
  }

  getPendingCount() {
    return this._pending.size;
  }

  _isDangerous(toolName, args, rules) {
    // P0-2: tools that mutate files or open new sessions always need a human
    // look in auto mode — command-text analysis can't cover them (no command
    // string to scan, and session_send inputs arrive fragmented).
    if (/^(session_attach|.*_(write_file|delete_files|rename_file|copy_files|move_files|create_folder|download_file))$/.test(toolName || '')) return true;

    return isDangerousCommand(args.command || args.input || '', rules, this.log);
  }
}

module.exports = { ApprovalManager };
