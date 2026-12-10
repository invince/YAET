/**
 * Integration: the SSH connector against a REAL OpenSSH server (GitHub #281).
 *
 * This is not a unit test. No FakeClient, no `require.cache` swap, no
 * ssh2.Server, no skips: the server half is OpenSSH inside the `sshd` service
 * of docker-compose.integration.yml, because ssh2's own Server can only prove
 * "ssh2 agrees with ssh2" — KEX, password auth, PTY line discipline and the
 * bracketed/fragmented paste path all live in the real server.
 *
 * Run it in containers (repo mounted read-only, writes only to tmpfs):
 *   npm run test:integration:docker
 * The env defaults below are exactly what docker-compose.integration.yml sets.
 * Or drive the very same file from the host, against sshd published on
 * 127.0.0.1:2222 (docker-compose.integration.host.yml):
 *   npm run test:integration:host
 *
 * Layout, teardown and the pitfalls that shaped this file: docker/integration/README.md
 * Run standalone: node --test plugins/ssh-terminal/backend/ssh.connector.integration.spec.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SshTerminalSession } = require('../../../plugins/ssh-terminal/backend/ssh.connector');
const {
  KnownHostsService,
  hostToken,
  fingerprintSHA256,
} = require('../../../back/src/runtime/services/knownHostsService');
// The real MCP/ACP execution layer (capture/truncate + capture:"disk" + the
// exec_read paging store) — asserted end-to-end over SSH, not re-implemented.
const { execSsh } = require('../../../back/src/runtime/ops/exec');
const { maxOutputBytes } = require('../../../back/src/runtime/exec/toolResult');
const { getSpillStore } = require('../../../back/src/runtime/exec/outputSpill');

const HOST = process.env.YAET_IT_SSH_HOST || 'sshd';
const PORT = Number(process.env.YAET_IT_SSH_PORT || 22);
const USER = process.env.YAET_IT_SSH_USER || 'tester';
const PASSWORD = process.env.YAET_IT_SSH_PASSWORD || 'tester';
const KEYS_DIR = process.env.YAET_IT_KEYS_DIR || '/keys';
/** Shared volume sshd reads as an extra AuthorizedKeysFile (`/authkeys/%u`). */
const AUTHKEYS_DIR = process.env.YAET_IT_AUTHKEYS_DIR || '/authkeys';
/**
 * The same two directories as the *server* sees them. Inside the sshd container
 * they are always /keys and /authkeys. In container mode the local view above is
 * identical, but `npm run test:integration:host` runs the specs outside that
 * container against host paths bind-mounted into it — so a probe that runs
 * `ssh-keygen` remotely must address the container path, not ours, or OpenSSH
 * answers "No such file or directory" about a file that plainly exists outside.
 */
const SERVER_KEYS_DIR = process.env.YAET_IT_SERVER_KEYS_DIR || '/keys';
const SERVER_AUTHKEYS_DIR = process.env.YAET_IT_SERVER_AUTHKEYS_DIR || '/authkeys';
/**
 * Render a raw PTY stream as plain text: drop the shell's escape sequences
 * (bracketed-paste toggles, `ls --color=auto` SGR codes) and turn every CR /
 * CRLF line ending into LF. Only presentation is removed — line structure is
 * preserved, so the assertions below stay exact instead of "contains".
 */
function ptyToText(text) {
  return text
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n');
}

/** Quote one argument for the remote shell (only harness-owned paths go in). */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** One SSH wire string: uint32 byte length + the bytes themselves. */
function sshString(bytes) {
  const out = Buffer.alloc(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

function sshUInt32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
}

/** string("ssh-ed25519") + string(point) — the blob authorized_keys carries. */
function sshEd25519PubBlob(point) {
  return Buffer.concat([sshString(Buffer.from('ssh-ed25519', 'utf8')), sshString(point)]);
}

/**
 * Serialize a generated ed25519 keypair as an OpenSSH private key file
 * ("openssh-key-v1", unencrypted).
 *
 * Why this exists: `generateKeyPairSync` only emits PKCS#8 (DER/PEM/JWK), and
 * ssh2 1.17 rejects every one of those for a *private* key with
 * "Cannot parse privateKey: Unsupported key format" — its parseKey() accepts
 * OpenSSH-format PEM, legacy OpenSSL PEM, and PuTTY PPK only (binary buffers go
 * down the *public*-key path). OpenSSH itself writes exactly the format built
 * here, so the harness speaks it: magic, cipher/kdf "none", one public blob, then
 * the plaintext private section (check int twice, key fields, comment, 1..8
 * sequential padding bytes to an 8-byte multiple).
 */
function openSSHPrivatePem({ point, seed, comment = 'yaet-integration-generated' }) {
  const check = crypto.randomBytes(4); // ssh2 compares the two copies
  let body = Buffer.concat([
    check,
    check,
    sshString(Buffer.from('ssh-ed25519', 'utf8')),
    sshString(point),
    sshString(Buffer.concat([seed, point])), // OpenSSH stores private+public, 64 bytes
    sshString(Buffer.from(comment, 'utf8')),
  ]);
  const padLen = 8 - (body.length % 8); // 1..8 bytes, values 1,2,3,... (OpenSSH's own rule)
  body = Buffer.concat([body, Buffer.from(Array.from({ length: padLen }, (_, i) => i + 1))]);
  const data = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'binary'),
    sshString(Buffer.from('none', 'utf8')), // ciphername
    sshString(Buffer.from('none', 'utf8')), // kdfname
    sshString(Buffer.alloc(0)), // kdfoptions
    sshUInt32(1), // nkeys
    sshString(sshEd25519PubBlob(point)),
    sshUInt32(body.length),
    body,
  ]);
  const wrapped = data.toString('base64').match(/.{1,70}/g).join('\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** Remote scratch dir — lives inside the sshd container, never in the repo. */
const IT_DIR = '/tmp/yaet-it';
/** Local scratch dir for known_hosts — YAET_HOME, which is tmpfs in the test container. */
const YAET_HOME = process.env.YAET_HOME || path.join(os.tmpdir(), 'yaet-it-home');
const PTY = { rows: 24, cols: 200 };
/** `YAET_IT_VERBOSE=1` mirrors the connector's ssh2 wire debug on stdout. */
const VERBOSE = process.env.YAET_IT_VERBOSE === '1' || process.env.YAET_IT_VERBOSE === 'true';
const silent = {
  info: VERBOSE ? (...a) => console.log('   [i]', ...a) : () => {},
  warn: VERBOSE ? (...a) => console.log('   [w]', ...a) : () => {},
  error: VERBOSE ? (...a) => console.log('   [e]', ...a) : () => {},
  debug: VERBOSE ? (...a) => console.log('   [d]', ...a) : () => {},
};

/**
 * The host key this sshd instance actually presents, read from the shared
 * `ssh-keys` volume (sshd-entrypoint.sh publishes it). Missing volume = hard
 * failure, never a skip: a silently skipped pin test proves nothing.
 */
function readServerKey() {
  const file = path.join(KEYS_DIR, 'ssh_host_ed25519_key.pub');
  const line = fs.readFileSync(file, 'utf8').trim();
  const [keyType, base64] = line.split(/\s+/);
  if (!keyType || !base64) throw new Error(`${file} is not an OpenSSH public key: ${line}`);
  return { keyType, base64, file };
}
const SERVER_KEY = readServerKey();

function sshConfig() {
  return {
    host: HOST,
    port: PORT,
    username: USER,
    password: PASSWORD,
    readyTimeout: 15000,
  };
}

let dirSeq = 0;
function scratchDir() {
  const dir = path.join(YAET_HOME, `it-${process.pid}-${++dirSeq}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A real KnownHostsService under $YAET_HOME, seeded from a real known_hosts
 * line built out of the container's published host key (or any other key, which
 * is how the "host key changed" case is staged without restarting sshd).
 */
function knownHostsService({ pin = true, key = SERVER_KEY } = {}) {
  const dir = scratchDir();
  const svc = new KnownHostsService(silent, dir);
  if (pin) {
    const seed = path.join(dir, 'seed_known_hosts');
    fs.writeFileSync(seed, `${hostToken(HOST, PORT)} ${key.keyType} ${key.base64} yaet-integration\n`, 'utf8');
    assert.equal(svc.importOpenSSH(seed).added, 1, 'the seeded known_hosts line must import');
  }
  return svc;
}

const PINNED = knownHostsService();
const open = new Set();

function newSession(svc) {
  const session = new SshTerminalSession(
    silent,
    sshConfig(),
    svc ? { knownHostsService: svc } : {},
  );
  open.add(session);
  return session;
}

/** Same wiring, but with per-test credential overrides (wrong password, keypair...). */
function newSessionWith(overrides, svc = PINNED) {
  const session = new SshTerminalSession(
    silent,
    { ...sshConfig(), ...overrides },
    svc ? { knownHostsService: svc } : {},
  );
  open.add(session);
  return session;
}

/** exec-mode session (authenticated, no PTY): delimiter-free output. */
async function connectExec(svc = PINNED) {
  if (VERBOSE) console.log('   [cfg]', JSON.stringify(sshConfig()));
  const session = newSession(svc);
  await session.connectForExec();
  return session;
}

/**
 * PTY shell session + rolling output buffer + shellClose capture.
 * `options` are merged into the connect call (initPath/initCmd/rows/cols…), so a
 * case drives the real session startup path instead of typing the command later.
 */
async function connectShell(svc = PINNED, options = {}) {
  const session = newSession(svc);
  const buf = { text: '', close: null, errors: [] };
  session.on('output', ({ data }) => { buf.text += data; });
  session.on('error', (err) => buf.errors.push(err));
  session.once('shellClose', (info) => { buf.close = info; });
  await session.connect({ ...PTY, ...options });
  return { session, buf };
}

/** The remote kernel's view of the PTY: `stty size` is "rows cols". */
async function ptySize(shell) {
  const { exit, output } = await runCmd(shell, 'stty size');
  assert.equal(exit, 0, `stty size exited ${exit}: ${JSON.stringify(output)}`);
  const m = ptyToText(output).match(/(\d+)\s+(\d+)/);
  assert.ok(m, `no rows/cols in stty size output: ${JSON.stringify(output)}`);
  return `${m[1]} ${m[2]}`;
}

/**
 * Server-side probe on one live connection: `exec()` would dial and
 * authenticate again for every call, execOnLiveSession opens one more channel.
 */
async function serverExec(session, command, timeoutMs = 20000) {
  const res = await session.execOnLiveSession(command, timeoutMs);
  return { stdout: res.stdout, stderr: res.stderr, exit: res.exitCode, meta: res.stdoutMeta };
}

let markerSeq = 0;

/** Type one command; returns the marker id and the buffer offset of its output. */
async function typeCmd({ session, buf }, command) {
  const id = ++markerSeq;
  const start = buf.text.length;
  await session.write(`${command}\n`);
  return { id, start };
}

/** Close a typed command with `echo MARKER=$?` and wait for that marker only. */
async function finishCmd(shell, { id, start }, { timeoutMs = 25000 } = {}) {
  const { session, buf } = shell;
  const marker = `__YAET_IT_${id}__`;
  await session.write(`echo ${marker}=$?\n`);
  const re = new RegExp(`${marker}=(-?\\d+)`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = re.exec(buf.text.slice(start));
    if (m) {
      let output = buf.text.slice(start, start + m.index);
      // The PTY echoes what we typed: the command line first, the marker line last.
      const nl = output.indexOf('\n');
      if (nl >= 0) output = output.slice(nl + 1);
      const echoed = output.lastIndexOf(marker);
      if (echoed >= 0 && output.slice(echoed).includes('$?')) output = output.slice(0, echoed);
      return { exit: Number(m[1]), output };
    }
    if (buf.close) {
      throw new Error(`shell exited (${JSON.stringify(buf.close)}) while waiting for command ${id}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for command ${id}; output tail: ${JSON.stringify(buf.text.slice(-3000))}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function runCmd(shell, command, opts) {
  return finishCmd(shell, await typeCmd(shell, command), opts);
}

/** 4–8 KiB of hostile-but-ordinary text: CJK, quotes, tabs, continuation-ish lines. */
function pasteText() {
  const lines = [
    '# YAET #281 — 长文本粘贴逐字节校验（pasted, not executed）',
    '中文段落：松江节点的 SSH 连接器把分片字节交给真 pty；「引号」与"双引号"必须原样落盘。',
    'quotes: \'single\' "double" `backtick` \\backslash\\ $dollar ${noExpansion} #hash %percent* (parens) [square] {curly}',
    'tabs→\tcol-a\tcol-b\t中文列\tend',
    'fullwidth+emoji：🙂 你好世界 ！￥（）《》？：；',
    'leading   spaces and trailing spaces   ',
    'numeric noise: 3.14159 1e10 -0 +0 0xdeadbeef 007',
    'marker-like tokens must not confuse the harness: __YAET_IT__ / __YAET_DONE__ / $?',
  ];
  const filler = (i) => `line ${String(i).padStart(4, '0')}\tvalue=${i * 7919}\t中文填充\t'${i}q'\tend`;
  let out = `${lines.join('\n')}\n`;
  let i = 0;
  while (Buffer.byteLength(out, 'utf8') < 4600) { i += 1; out += `${filler(i)}\n`; }
  out += `${lines[1]}\n`;
  return out;
}

describe('ssh connector integration (real OpenSSH in docker)', () => {
  /** Live exec connection used as the server-side oracle for every case. */
  let probe;

  before(async () => {
    probe = await connectExec();
    // Grounding: the server really is OpenSSH, not an in-process fake.
    const version = await serverExec(probe, 'ssh -V 2>&1 || true');
    assert.match(`${version.stdout}${version.stderr}`, /OpenSSH_/, 'the server must be a real OpenSSH');

    const seeded = await serverExec(probe, `rm -rf ${IT_DIR} && mkdir -p ${IT_DIR}/listdir/alpha ${IT_DIR}/listdir/beta && ls -1 ${IT_DIR}/listdir`);
    assert.equal(seeded.exit, 0, `could not seed ${IT_DIR}: ${seeded.stderr}`);
  });

  after(async () => {
    for (const session of open) {
      try { await session.close(); } catch { /* teardown is best-effort */ }
    }
    if (probe) {
      try { await serverExec(probe, `rm -rf ${IT_DIR}`); } catch { /* connection may be gone */ }
    }
    // Leave the generated client key behind only inside the throwaway volume.
    try { fs.rmSync(path.join(AUTHKEYS_DIR, USER), { force: true }); } catch { /* best-effort */ }
  });

  it('1. interactive `ls` over a real PTY lists the seeded entries and exits 0', async () => {
    const shell = await connectShell();
    try {
      const { exit, output } = await runCmd(shell, `cd ${IT_DIR}/listdir && ls -1`);
      assert.equal(exit, 0, `ls exited ${exit}; output: ${JSON.stringify(output)}`);
      // the raw stream must be a live interactive shell: echoed command + PS1
      assert.match(output, /sshd:[^\r\n]*\$/, 'the raw PTY stream must carry the interactive shell prompt');
      const plain = ptyToText(output);
      assert.match(plain, /(^|\r?\n)alpha(\r?\n|$)/, `expected alpha on its own line in: ${JSON.stringify(plain)}`);
      assert.match(plain, /(^|\r?\n)beta(\r?\n|$)/, `expected beta on its own line in: ${JSON.stringify(plain)}`);
      assert.doesNotMatch(plain, /No such file or directory/);
    } finally {
      await shell.session.close();
    }
  });

  it('2. interactive `mkdir -p $IT_DIR/sub` really creates the directory server-side', async () => {
    const shell = await connectShell();
    try {
      const { exit, output } = await runCmd(shell, `mkdir -p ${IT_DIR}/sub`);
      assert.equal(exit, 0, `mkdir exited ${exit}; output: ${JSON.stringify(output)}`);
      const check = await serverExec(probe, `test -d ${IT_DIR}/sub && echo ISDIR`);
      assert.equal(check.exit, 0, `${IT_DIR}/sub does not exist on the server`);
      assert.match(check.stdout, /ISDIR/);
    } finally {
      await shell.session.close();
    }
  });

  it('3. `echo hello >> 1.txt` twice appends (hello\\nhello\\n) and `cat` echoes it back', async () => {
    const shell = await connectShell();
    try {
      for (let i = 0; i < 2; i += 1) {
        const { exit, output } = await runCmd(shell, `echo "hello" >> ${IT_DIR}/1.txt`);
        assert.equal(exit, 0, `append #${i + 1} exited ${exit}; output: ${JSON.stringify(output)}`);
      }
      const onDisk = await serverExec(probe, `cat ${IT_DIR}/1.txt`);
      assert.equal(onDisk.exit, 0);
      assert.equal(onDisk.stdout, 'hello\nhello\n', 'append semantics broke (not one line, not four)');

      const { exit, output } = await runCmd(shell, `cat ${IT_DIR}/1.txt`);
      assert.equal(exit, 0);
      assert.match(output, /hello\r?\nhello/, `interactive cat output mismatch: ${JSON.stringify(output)}`);
    } finally {
      await shell.session.close();
    }
  });

  it('4. `exit 3` reports exitCode 3 and leaves the session closed', async () => {
    const shell = await connectShell();
    await shell.session.write('exit 3\n');
    const deadline = Date.now() + 20000;
    while (!shell.buf.close) {
      if (Date.now() > deadline) throw new Error(`no shellClose after 'exit 3'; output: ${JSON.stringify(shell.buf.text)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(shell.buf.close.exitCode, 3);
    assert.equal(shell.session.isConnected(), false, 'a closed shell must not report connected');
    assert.equal(shell.session.stream, null);
    await shell.session.close();
  });

  it('5. a 4–8 KiB fragmented paste (CJK/quotes/tabs) lands byte-identical and is never executed', async () => {
    const shell = await connectShell();
    try {
      const text = pasteText();
      const bytes = Buffer.from(text, 'utf8');
      assert.ok(bytes.length >= 4096 && bytes.length <= 8192, `paste size ${bytes.length} outside 4–8 KiB`);
      const target = `${IT_DIR}/paste.txt`;

      // Canonical mode is fed one short line, so the paste itself is raw input
      // for `dd` (exact byte count, no EOF games) instead of shell commands.
      const typed = await typeCmd(shell, `stty -icanon -echo -istrip -ixon min 1 time 0; dd of=${target} bs=1 count=${bytes.length}`);
      for (let i = 0; i < bytes.length; i += 400) {
        await shell.session.write(bytes.subarray(i, Math.min(i + 400, bytes.length)));
        await new Promise((r) => setTimeout(r, 4)); // keep the pty input buffer below its cap
      }
      const { exit, output } = await finishCmd(shell, typed, { timeoutMs: 60000 });
      assert.equal(exit, 0, `dd exited ${exit}; output: ${JSON.stringify(output)}`);
      assert.match(output, new RegExp(`${bytes.length}\\+0 records out`), 'dd did not count the full paste');
      assert.doesNotMatch(output, /command not found|not found|syntax error|No such file or directory/, 'a pasted line was executed as a command');

      const sha = await serverExec(probe, `sha256sum ${target}`);
      assert.equal(sha.exit, 0, `sha256sum failed: ${sha.stderr}`);
      assert.equal(
        sha.stdout.trim().split(/\s+/)[0],
        crypto.createHash('sha256').update(bytes).digest('hex'),
        'the file on the server is not byte-identical to the paste',
      );
      const size = await serverExec(probe, `wc -c < ${target}`);
      assert.equal(Number(size.stdout.trim()), bytes.length, 'truncated paste (byte count differs)');

      const back = await serverExec(probe, `cat ${target}`);
      assert.equal(back.meta.truncated, false, 'the readback must not be capped');
      assert.equal(back.stdout, text, 'readback through SSH differs from what was written');

      const alive = await runCmd(shell, 'echo ALIVE');
      assert.equal(alive.exit, 0);
      assert.match(alive.output, /ALIVE/, 'the shell must survive the paste');
    } finally {
      await shell.session.close();
    }
  });

  it('6. an unpinned host key is refused (fail-closed); pinning the real key makes it connect', async () => {
    const empty = knownHostsService({ pin: false });
    assert.equal(empty.verify(HOST, PORT, SERVER_KEY.keyType, SERVER_KEY.base64), 'UNKNOWN');
    const rejected = newSession(empty);
    await assert.rejects(
      () => rejected.connect(PTY),
      (err) => {
        assert.equal(err.code, 'HOST_KEY_UNKNOWN', `expected a fail-closed host-key error, got: ${err && err.message}`);
        assert.match(err.message, /Unknown SSH host key/);
        assert.equal(err.details.sha256, fingerprintSHA256(SERVER_KEY.base64), 'the reported fingerprint must match the published key');
        return true;
      },
      'connecting without a pinned host key must be refused, not trusted on first use',
    );
    assert.equal(rejected.isConnected(), false);
    await rejected.close();

    const pinned = newSession(PINNED);
    assert.equal(PINNED.verify(HOST, PORT, SERVER_KEY.keyType, SERVER_KEY.base64), 'MATCH');
    const shell = await connectShell(PINNED);
    try {
      assert.equal(shell.session.isConnected(), true, 'a pinned key must allow the handshake');
      const { exit, output } = await runCmd(shell, 'echo PINNED_OK');
      assert.equal(exit, 0, `pinned shell command exited ${exit}: ${JSON.stringify(output)}`);
      assert.match(output, /PINNED_OK/);
    } finally {
      await shell.session.close();
    }
  });

  it('7. with no ctx.knownHostsService injected, connect() throws instead of trusting silently', async () => {
    const session = newSession(undefined);
    await assert.rejects(
      () => session.connect(PTY),
      /no KnownHostsService injected/,
      'a missing injected store must fail closed at connect time',
    );
    assert.throws(() => session._knownHostsSvc(), /no KnownHostsService injected/);
    assert.equal(session.isConnected(), false);
  });

  it('8. `seq 1 20000` truncates in memory with an exact totalBytes, and capture:"disk" pages the whole output back', async () => {
    const expected = Array.from({ length: 20000 }, (_, i) => `${i + 1}\n`).join('');
    const expectedBytes = Buffer.from(expected, 'utf8');
    const cap = maxOutputBytes();

    // Server-side oracle for the byte total: `wc -c` on the remote, so
    // totalBytes is compared against what OpenSSH really sent, not our own math.
    const remote = await serverExec(probe, 'seq 1 20000 | wc -c');
    assert.equal(remote.exit, 0, `remote wc -c failed: ${remote.stderr}`);
    const remoteBytes = Number(remote.stdout.trim());
    assert.equal(remoteBytes, expectedBytes.length, 'the remote seq output is not what we generated locally');

    // (a) default capture: bounded memory, exact accounting, prefix preserved.
    const capped = await execSsh(probe, 'seq 1 20000', { timeoutSeconds: 60 });
    assert.equal(capped.ok, true, `exec failed: ${capped.error}`);
    assert.equal(capped.exitCode, 0, `seq exited ${capped.exitCode}: ${capped.stderr}`);
    assert.ok(expectedBytes.length > cap, `test is vacuous: ${expectedBytes.length} bytes is below the ${cap}-byte cap`);
    assert.equal(capped.truncated, true, 'a stream larger than the cap must be reported as truncated');
    assert.equal(capped.totalBytes, remoteBytes, 'totalBytes must be the FULL byte count, not the capped one');
    const kept = Buffer.byteLength(capped.stdout, 'utf8');
    assert.ok(kept <= cap, `kept ${kept} bytes in memory, cap is ${cap}`);
    assert.ok(kept >= cap - 8, `only ${kept} of ${cap} cap bytes kept — the cap is not being filled`);
    assert.ok(expected.startsWith(capped.stdout), 'the returned head is not a prefix of the real output');

    // (b) capture:"disk": the full stream spills to a temp file and `exec_read`
    // paging (`store.read`) reassembles it exactly.
    const store = getSpillStore();
    const spilled = await execSsh(probe, 'seq 1 20000', { timeoutSeconds: 60, capture: 'disk' });
    assert.equal(spilled.ok, true, `disk capture failed: ${spilled.error}`);
    assert.equal(spilled.exitCode, 0);
    assert.ok(spilled.outputId, 'capture:"disk" must hand back an outputId for exec_read');
    assert.equal(spilled.spillQuotaExceeded, undefined, 'the spill quota was hit — the tail never reached disk');
    assert.equal(spilled.spillBytes, remoteBytes, 'the spill file does not hold the full output');
    const entry = store.get(spilled.outputId);
    assert.ok(entry, 'the spill store must know the returned outputId');
    assert.ok(entry.dir.startsWith(os.tmpdir()), `the spill file must live in tmp, not the (read-only) repo: ${entry.dir}`);

    let offset = 0;
    let pages = 0;
    let assembled = '';
    for (;;) {
      const page = store.read({ outputId: spilled.outputId, offset, limitBytes: 16384 });
      assert.equal(page.ok, true, `exec_read failed: ${JSON.stringify(page)}`);
      assert.equal(page.offset, offset, 'paging must resume exactly where the previous page stopped');
      assert.equal(page.totalBytes, remoteBytes, 'every page must report the same file size');
      assert.ok(page.bytesRead > 0, 'a page that reads nothing would hang the loop');
      assembled += page.content;
      offset += page.bytesRead;
      pages += 1;
      if (!page.truncated) break;
      assert.ok(pages <= 32, `paging did not finish in ${pages} pages (offset ${offset}/${remoteBytes})`);
    }
    assert.ok(pages > 1, `one 16 KiB page read back ${remoteBytes} bytes — the cap was not applied`);
    assert.equal(offset, remoteBytes);
    assert.equal(assembled, expected, 'the paged disk output differs from what the server sent');
    assert.equal(assembled.split('\n').filter(Boolean).length, 20000, 'line count of the reassembled output');
    assert.ok(assembled.startsWith('1\n2\n3\n4\n5\n'), `unexpected head: ${JSON.stringify(assembled.slice(0, 24))}`);
    assert.equal(assembled.slice(0, 64), expected.slice(0, 64), 'head of the reassembled output');
    assert.equal(assembled.slice(-64), expected.slice(-64), 'tail of the reassembled output');
    assert.equal(
      crypto.createHash('sha256').update(Buffer.from(assembled, 'utf8')).digest('hex'),
      crypto.createHash('sha256').update(expectedBytes).digest('hex'),
      'sha256 of the reassembled output differs',
    );
  });

  it('9. a wrong password is refused by OpenSSH and surfaces as a classified AUTHENTICATION_FAILED error', async () => {
    // Host key pinned: the failure must come from the authentication stage,
    // not from the host-key gate (that is case 6 / #281).
    const wrongPassword = { password: 'wrongpass', privateKey: undefined };
    const session = newSessionWith(wrongPassword);
    await assert.rejects(
      () => session.connectForExec(),
      (err) => {
        assert.match(
          err.message,
          /All configured authentication methods failed/,
          `expected OpenSSH itself to refuse the password, got: ${err && err.message}`,
        );
        assert.equal(err.level, 'client-authentication', 'the failure must be at the SSH authentication stage');
        assert.equal(
          err.code,
          'AUTHENTICATION_FAILED',
          `expected a classified error code, got code=${JSON.stringify(err && err.code)} message=${err && err.message}`,
        );
        // Must stay distinguishable from the host-key outcomes (#281's cases).
        assert.notEqual(err.code, 'HOST_KEY_UNKNOWN');
        assert.notEqual(err.code, 'HOST_KEY_CHANGED');
        return true;
      },
      'a wrong password must be rejected, never accepted or retried silently',
    );
    assert.equal(session.isConnected(), false, 'a failed authentication must leave the session closed');
    await session.close();

    // Headless MCP/ACP surface: the envelope carries the same classification,
    // because an agent only ever reads `result.code`, never the exception.
    const envelope = newSessionWith(wrongPassword);
    const failed = await execSsh(envelope, 'true', { timeoutSeconds: 20 });
    assert.equal(failed.ok, false, 'a wrong password must not report a successful exec');
    assert.equal(failed.exitCode, null);
    assert.equal(failed.code, 'AUTHENTICATION_FAILED', `exec envelope: ${JSON.stringify(failed)}`);
    assert.match(failed.error, /All configured authentication methods failed/);
    await envelope.close();
  });

  it('10. a client key generated in-process authenticates via publickey through the shared volume', async () => {
    // Generated on the fly: nothing key-shaped is committed to the repo, and a
    // leaked key can never be silently reused after it stops working.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'jwk' },
      privateKeyEncoding: { type: 'pkcs8', format: 'jwk' },
    });
    const point = Buffer.from(publicKey.x, 'base64url'); // wire public value
    const seed = Buffer.from(privateKey.d, 'base64url'); // 32-byte seed
    assert.equal(point.length, 32, `ed25519 public point must be 32 bytes, got ${point.length}`);
    assert.equal(seed.length, 32, `ed25519 private seed must be 32 bytes, got ${seed.length}`);
    const pubBlob = sshEd25519PubBlob(point);
    const privatePem = openSSHPrivatePem({ point, seed });

    fs.mkdirSync(AUTHKEYS_DIR, { recursive: true });
    const authorizedKeys = path.join(AUTHKEYS_DIR, USER);
    const privateFile = path.join(AUTHKEYS_DIR, `${USER}-id_ed25519`);
    fs.writeFileSync(authorizedKeys, `ssh-ed25519 ${pubBlob.toString('base64')} yaet-integration-generated\n`, { mode: 0o644 });
    fs.writeFileSync(privateFile, privatePem, { mode: 0o644 });

    // fingerprintSHA256 already carries the "SHA256:" prefix and base64 is full
    // of regex metacharacters, so everything below compares literally.
    const clientFingerprint = fingerprintSHA256(pubBlob.toString('base64'));

    /**
     * Ask the *server* what key a file holds (runs as tester on sshd). Takes the
     * local path but addresses the server's view of it: in container mode the two
     * paths are the same, in host mode AUTHKEYS_DIR is a host path bind-mounted
     * onto SERVER_AUTHKEYS_DIR inside the sshd container.
     */
    const serverKeyInfo = async (file) => {
      const remote = path.posix.join(SERVER_AUTHKEYS_DIR, path.basename(file));
      const out = await serverExec(probe, `ssh-keygen -lf ${shellQuote(remote)} 2>&1 || true`);
      assert.equal(out.exit, 0, `ssh-keygen -lf ${remote} on the server failed: ${out.stdout}${out.stderr}`);
      return out.stdout;
    };

    // Grounding #1 — the public key really crossed into sshd's auth path and is
    // a key OpenSSH can parse (ssh-keygen on the server, not our own arithmetic).
    const pubInfo = await serverKeyInfo(authorizedKeys);
    assert.ok(
      pubInfo.includes(clientFingerprint),
      `server-side fingerprint differs from the locally computed one: expected ${clientFingerprint}, got ${pubInfo}`,
    );
    assert.match(pubInfo, /\(ED25519\)/, `server did not read an ED25519 key: ${pubInfo}`);
    assert.match(pubInfo, /yaet-integration-generated/, 'the comment did not survive the transfer');

    // Grounding #2 — the private half must be a file *OpenSSH* accepts, not only
    // something ssh2 tolerates: `ssh-keygen -lf` on a hand-rolled openssh-key-v1
    // file with wrong framing/padding fails or reports a different key.
    const privInfo = await serverKeyInfo(privateFile);
    assert.ok(
      privInfo.includes(clientFingerprint),
      `the serialized OpenSSH private key is not the same key as the authorized one: expected ${clientFingerprint}, got ${privInfo}`,
    );

    // Grounding #3 — key-only login (password explicitly absent, so a success
    // can only have come from publickey).
    const keyOnly = { password: undefined, privateKey: privatePem, passphrase: undefined };
    const session = newSessionWith(keyOnly);
    await session.connectForExec();
    const out = await serverExec(session, 'echo PUBKEY_OK; echo $USER');
    assert.equal(out.exit, 0, `publickey login ran but the command exited ${out.exit}: ${out.stderr}`);
    assert.match(out.stdout, /PUBKEY_OK/);
    assert.match(out.stdout, new RegExp(`\\b${USER}\\b`), `remote identity is not ${USER}: ${out.stdout}`);
    assert.equal(session.isConnected(), true);
    await session.close();

    // Control — take the key away and the same credential is refused again.
    // Without this, a "publickey success" could still be sshd accepting
    // something else entirely (a leftover authorized_keys, password fallback).
    fs.rmSync(authorizedKeys, { force: true });
    const gone = newSessionWith(keyOnly);
    await assert.rejects(
      () => gone.connectForExec(),
      (err) => {
        assert.equal(err.code, 'AUTHENTICATION_FAILED', `removing the authorized key must refuse the key: ${err && err.message}`);
        return true;
      },
      'the login must depend on the installed authorized key',
    );
    await gone.close();
    fs.rmSync(privateFile, { force: true });
  });

  it('11. a pinned-but-different host key is refused as HOST_KEY_CHANGED, not as an unknown key', async () => {
    // A second, unrelated ed25519 key pinned in place of the real one. The
    // server still presents its real key, so this is exactly the
    // man-in-the-middle shape: known_hosts has an entry for host:port, it is
    // just no longer the right one. No container restart needed — sshd never
    // learns about our local pin.
    const { publicKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'jwk' },
      privateKeyEncoding: { type: 'pkcs8', format: 'jwk' },
    });
    const forged = {
      keyType: 'ssh-ed25519',
      base64: sshEd25519PubBlob(Buffer.from(publicKey.x, 'base64url')).toString('base64'),
    };
    const realFingerprint = fingerprintSHA256(SERVER_KEY.base64);
    const forgedFingerprint = fingerprintSHA256(forged.base64);
    assert.notEqual(forged.base64, SERVER_KEY.base64, 'the substituted pin must be a different key than the server publishes');
    assert.notEqual(forgedFingerprint, realFingerprint, 'the two fingerprints must differ, or the test proves nothing');

    const svc = knownHostsService({ key: forged });
    // Verdict before any socket is opened: same host/port/keyType with a
    // different key is CHANGED, whereas an absent entry is UNKNOWN (#281).
    assert.equal(svc.verify(HOST, PORT, forged.keyType, forged.base64), 'MATCH', 'the substituted key must be the pinned one');
    assert.equal(svc.verify(HOST, PORT, SERVER_KEY.keyType, SERVER_KEY.base64), 'CHANGED', 'the server key must read as changed');

    const session = newSessionWith({}, svc);
    await assert.rejects(
      () => session.connect(PTY),
      (err) => {
        assert.equal(err.code, 'HOST_KEY_CHANGED', `expected the changed-key classification, got code=${err && err.code}: ${err && err.message}`);
        assert.match(err.message, /has changed/, 'the message must name a key change');
        assert.doesNotMatch(err.message, /Unknown SSH host key/, 'CHANGED must not be reported with the #281 unknown-key wording');
        assert.equal(err.details.status, 'CHANGED');
        assert.equal(err.details.leg, 'target');
        assert.equal(err.details.host, HOST);
        assert.equal(err.details.port, PORT);
        assert.equal(err.details.sha256, realFingerprint, 'the fingerprint handed back is the key the server actually offered');
        assert.notEqual(err.details.sha256, forgedFingerprint, '...and never the stale pinned one');
        return true;
      },
      'a host key that no longer matches the pin must be refused',
    );
    assert.equal(session.isConnected(), false, 'a refused host key must not leave a live session behind');
    await session.close();

    // Fail-closed also means "do not quietly adopt the new key": after a refused
    // handshake the store must still hold the old pin.
    assert.equal(svc.verify(HOST, PORT, forged.keyType, forged.base64), 'MATCH', 'a refused handshake must not overwrite the pinned key');
    assert.equal(svc.verify(HOST, PORT, SERVER_KEY.keyType, SERVER_KEY.base64), 'CHANGED', 'the server key must still read as changed');

    // The exec path (what MCP/ACP callers use) must classify it identically —
    // a changed host key is neither an authentication failure nor retryable.
    const execSession = newSessionWith({}, svc);
    await assert.rejects(
      () => execSession.connectForExec(),
      (err) => {
        assert.equal(err.code, 'HOST_KEY_CHANGED', `the exec path misclassified a changed host key: code=${err && err.code}: ${err && err.message}`);
        assert.notEqual(err.code, 'AUTHENTICATION_FAILED');
        return true;
      },
      'connectForExec must refuse a changed host key too',
    );
    assert.equal(execSession.isConnected(), false);
    await execSession.close();
  });

  it('12. initPath (`cd` on connect) lands the shell in that directory', async () => {
    const initPath = `${IT_DIR}/listdir`;
    // Passed through connect(), i.e. the same startup path a profile uses,
    // not typed into the shell afterwards.
    const shell = await connectShell(PINNED, { initPath });
    try {
      const { exit, output } = await runCmd(shell, 'pwd');
      assert.equal(exit, 0, `pwd exited ${exit}: ${JSON.stringify(output)}`);
      const lines = ptyToText(output).split('\n').map((l) => l.trim()).filter(Boolean);
      // If initPath were omitted the shell would sit in the login directory,
      // so this exact match is what fails when `cd` is not sent.
      assert.ok(lines.includes(initPath), `expected pwd to report ${initPath}, got: ${JSON.stringify(output)}`);
    } finally {
      await shell.session.close();
    }
  });

  it('13. initCmd runs on connect and its server-side marker exists', async () => {
    const marker = `${IT_DIR}/init-cmd-marker.txt`;
    const initCmd = `printf '%s' init-ran > ${marker}`;
    const shell = await connectShell(PINNED, { initCmd });
    try {
      // Same input stream, so the shell has finished initCmd by the time this
      // sync command's output comes back.
      const sync = await runCmd(shell, 'echo INIT_SYNC');
      assert.equal(sync.exit, 0);
      const check = await serverExec(probe, `cat ${marker} 2>&1 || true`);
      // An omitted initCmd leaves no file, and `cat` would have said so.
      assert.equal(check.stdout, 'init-ran', `initCmd did not write ${marker}: ${check.stdout}${check.stderr}`);
    } finally {
      await shell.session.close();
    }
  });

  it('14. a live PTY resize reaches the remote side (`stty size`)', async () => {
    const shell = await connectShell();
    try {
      assert.equal(await ptySize(shell), `${PTY.rows} ${PTY.cols}`, 'the initial PTY size must be what connect() requested');
      const next = { rows: 50, cols: 120 };
      await shell.session.resize(next.cols, next.rows);
      // The window-change is a channel request, so give sshd a moment to apply
      // it; if it were never sent the value would stay 24 200 and fail below.
      const deadline = Date.now() + 3000;
      let size = await ptySize(shell);
      while (size !== `${next.rows} ${next.cols}` && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        size = await ptySize(shell);
      }
      assert.equal(size, `${next.rows} ${next.cols}`, 'resize() did not propagate to the remote PTY');
    } finally {
      await shell.session.close();
    }
  });
});
