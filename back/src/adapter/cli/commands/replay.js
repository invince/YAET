/**
 * `yaet replay <file.cast>` - replay an asciinema v2 recording to stdout
 * (roadmap C1). Human/read-only path.
 *
 *   replay <file> [--speed <n>] [--instant] [--max-wait <seconds>]
 *
 * Only output ('o') events are printed; input ('i') and resize ('r') are part
 * of the file but cannot be meaningfully replayed into a pipe. Timing follows
 * the recording at --speed (default 1), each gap capped at --max-wait seconds
 * (default 2) so a long idle in a recording does not hang the replay.
 * --instant ignores timing entirely.
 */
const fs = require('fs');
const { parseAsciinema } = require('../../../runtime/session/asciinema');

function parseArgs(argv) {
  const opts = { file: null, speed: 1, instant: false, maxWait: 2 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--speed') opts.speed = Number(argv[++i]);
    else if (a === '--instant') opts.instant = true;
    else if (a === '--max-wait') opts.maxWait = Number(argv[++i]);
    else if (a.startsWith('--')) throw new Error(`Unknown option: ${a}`);
    else if (!opts.file) opts.file = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!opts.file) throw new Error('Usage: yaet replay <file.cast> [--speed <n>] [--instant] [--max-wait <s>]');
  if (!(opts.speed > 0)) throw new Error('--speed must be > 0');
  if (!(opts.maxWait >= 0)) throw new Error('--max-wait must be >= 0');
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runReplay(argv) {
  const opts = parseArgs(argv);
  const { header, events, skipped } = parseAsciinema(fs.readFileSync(opts.file, 'utf8'));

  process.stderr.write(
    `asciinema ${header.width}x${header.height}${header.title ? ` "${header.title}"` : ''}, `
    + `${events.length} events${skipped ? ` (${skipped} malformed lines skipped)` : ''}\n`,
  );

  let last = 0;
  for (const [time, type, data] of events) {
    if (type !== 'o') continue;
    if (!opts.instant) {
      const delay = Math.min(Math.max(0, time - last) / opts.speed, opts.maxWait);
      if (delay > 0) await sleep(delay * 1000);
    }
    process.stdout.write(data);
    last = time;
  }
  return 0;
}

module.exports = { runReplay };
