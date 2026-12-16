/**
 * asciinema v2 (.cast) parsing and replay planning (roadmap C1, in-app side).
 *
 * The backend owns recording; the renderer only needs to *play* a file back,
 * so this is the read half: parse JSONL events and turn them into timed steps
 * the replay dialog can schedule. Pure functions, no xterm, no Angular.
 */

export interface AsciinemaEvent {
  time: number;
  type: string;
  data: string;
}

export interface AsciinemaHeader {
  version: number;
  width: number;
  height: number;
  title?: string;
  timestamp?: number;
}

export interface AsciinemaRecording {
  header: AsciinemaHeader;
  events: AsciinemaEvent[];
  skipped: number;
}

export interface ReplayStep {
  /** Milliseconds to wait before applying this step. */
  delayMs: number;
  type: 'o' | 'r';
  data: string;
}

export function parseAsciinema(text: string): AsciinemaRecording {
  const lines = (text || '').split('\n').filter((line) => line.trim());
  if (lines.length === 0) throw new Error('empty recording');

  let header: AsciinemaHeader;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    throw new Error('invalid recording header');
  }
  if (!header || header.version !== 2) {
    throw new Error(`unsupported asciinema version: ${header?.version}`);
  }

  const events: AsciinemaEvent[] = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!Array.isArray(event) || event.length < 3
        || typeof event[0] !== 'number' || typeof event[1] !== 'string') {
      skipped++;
      continue;
    }
    events.push({time: event[0], type: event[1], data: String(event[2])});
  }
  return {header, events, skipped};
}

/**
 * Turn events into timed steps. Input ('i') events are dropped - replaying
 * keystrokes into a dead terminal is meaningless - while output ('o') and
 * resize ('r') are kept. `speed` scales the delays, `maxWaitMs` caps a long
 * idle gap, and `instant` collapses every delay to zero.
 */
export function planReplay(
  events: AsciinemaEvent[],
  {speed = 1, maxWaitMs = 5000, instant = false}: {speed?: number; maxWaitMs?: number; instant?: boolean} = {},
): ReplayStep[] {
  const steps: ReplayStep[] = [];
  let previous = 0;
  for (const event of events) {
    if (event.type !== 'o' && event.type !== 'r') continue;
    const gap = Math.max(0, event.time - previous);
    previous = event.time;
    const delayMs = instant ? 0 : Math.min(gap * 1000 / (speed > 0 ? speed : 1), maxWaitMs);
    steps.push({delayMs, type: event.type as 'o' | 'r', data: event.data});
  }
  return steps;
}
