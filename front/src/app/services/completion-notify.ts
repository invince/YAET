/**
 * Command-completion signal detection for terminal output (roadmap C3).
 *
 * "Long command finished, stop staring at the tab" signals that real tools
 * and shells already emit:
 *   - BEL (\x07): many CLIs ring the bell when done (build tools, `watch`, …)
 *   - OSC 9  (`ESC ] 9 ; text BEL`): iTerm2/Windows Terminal notification
 *   - OSC 777 (`ESC ] 777 ; notify ; title ; text BEL`): rxvt/urxvt notify
 * Terminators may be BEL or ST (`ESC \`).
 *
 * Pure functions — no Angular, no Electron — so they are unit-testable and
 * the only place this protocol lives.
 */

export type CompletionSignalKind = 'bell' | 'osc9' | 'osc777';

export interface CompletionSignal {
  kind: CompletionSignalKind;
  /** Human-readable text (OSC payload), empty for a bare BEL. */
  text: string;
  title?: string;
}

const ESC = '\x1b';
const BEL = '\x07';

export function extractCompletionSignal(chunk: string): CompletionSignal | null {
  if (!chunk) return null;

  const osc777 = new RegExp(`${ESC}\\]777;notify;([^;${BEL}]*)((?:;[^;${BEL}\\x1b]*)*)(?:${BEL}|${ESC}\\\\)`).exec(chunk);
  if (osc777) {
    const rest = (osc777[2] || '').replace(/^;/, '');
    return { kind: 'osc777', title: osc777[1] || undefined, text: rest };
  }

  const osc9 = new RegExp(`${ESC}\\]9;([^${BEL}\\x1b]*)(?:${BEL}|${ESC}\\\\)`).exec(chunk);
  if (osc9) {
    return { kind: 'osc9', text: osc9[1].trim() };
  }

  if (chunk.includes(BEL)) {
    return { kind: 'bell', text: '' };
  }
  return null;
}

export interface CompletionWebhookPayload {
  source: 'yaet-terminal';
  session: string;
  kind: CompletionSignalKind;
  title: string;
  text: string;
  ts: string;
}

export function buildWebhookPayload(
  sessionLabel: string,
  signal: CompletionSignal,
  now: Date = new Date(),
): CompletionWebhookPayload {
  const text = signal.text || 'Command finished';
  return {
    source: 'yaet-terminal',
    session: sessionLabel,
    kind: signal.kind,
    title: signal.title || `YAET — ${sessionLabel}`,
    text,
    ts: now.toISOString(),
  };
}

/** Settings modes (TerminalSettings.completionNotifyMode). */
export type CompletionNotifyMode = 'off' | 'toast' | 'full';

export function normalizeNotifyMode(value: unknown): CompletionNotifyMode {
  return value === 'off' || value === 'toast' || value === 'full' ? value : 'toast';
}
