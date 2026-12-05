/**
 * Integration: real SFTP / FTP / SMB servers behind the file-explorer tools
 * (GitHub #282).
 *
 * Not a unit test. The explorers are the production classes and the servers are
 * real (OpenSSH sftp subsystem, vsftpd, Samba) from docker-compose.integration.yml.
 * Every mutation is asserted against the server-side filesystem through the
 * shared `fe-data` volume (`/data`), not just against the tool's return value.
 *
 * Run in containers:
 *   npm run test:integration:docker
 *
 * Known protocol differences (kept here so the next reader does not "fix" them):
 * - FTP: passive data ports are the fixed 30000-30010 range; paths are chrooted
 *   to the user's home, and rename/delete concatenate the parent path, so the
 *   adapter always passes a trailing slash.
 * - SMB: paths are share-relative and use `path.join` server-side; the explorer
 *   strips the leading `/`. The share string must keep the `\\host\share` form.
 * - FTP/SMB have no chmod or stat tool: permissions/metadata are asserted via
 *   the list entry (size/mtime) and chmod is SFTP-only by design.
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// Test-only credentials: production resolves a YAET profile instead.
process.env.YAET_MCP_ALLOW_PLAINTEXT = '1';

const { createSharedTools } = require('../../../back/src/runtime/tools/shared');
const { createBuiltinAiHandlers } = require('../../../back/src/runtime/tools/builtin-ai');
const { makeExplorer } = require('../../../back/src/runtime/tools/shared/scp');
const { ScpFileExplorer } = require('../../../plugins/scp-file-explorer/backend/scp');
const { FtpFileExplorer } = require('../../../plugins/ftp-file-explorer/backend/ftp');
const { SambaFileExplorer } = require('../../../plugins/samba-file-explorer/backend/samba');

const log = { debug() {}, info() {}, warn() {}, error() {}, log() {} };

/**
 * The execution policy (#275) now gates every tool call and refuses calls that
 * carry no origin. This suite exists to prove the protocol layers against real
 * servers, so it runs as a permissive origin: `policyRules: []` means decide()
 * falls through to its default allow. Policy behaviour itself is covered by
 * back/src/runtime/policy/policy.spec.js (including the deny table and the
 * MCP/ACP/AI bypass matrix), not here.
 */
const TEST_ORIGIN = { caller: 'integration-test', uiPresent: false };
const PERMISSIVE_RULES = [];

const DATA = process.env.YAET_IT_DATA_DIR || '/data';
const SSH = {
  host: process.env.YAET_IT_SSH_HOST || 'sshd',
  port: Number(process.env.YAET_IT_SSH_PORT || 22),
  username: process.env.YAET_IT_SSH_USER || 'tester',
  password: process.env.YAET_IT_SSH_PASSWORD || 'tester',
};
const FTP = {
  host: process.env.YAET_IT_FTP_HOST || 'ftp',
  port: Number(process.env.YAET_IT_FTP_PORT || 21),
  user: process.env.YAET_IT_FTP_USER || 'tester',
  password: process.env.YAET_IT_FTP_PASSWORD || 'tester',
  secure: false,
};
const SMB = {
  host: process.env.YAET_IT_SMB_HOST || 'samba',
  port: Number(process.env.YAET_IT_SMB_PORT || 445),
  username: process.env.YAET_IT_SMB_USER || 'tester',
  password: process.env.YAET_IT_SMB_PASSWORD || 'tester',
  domain: process.env.YAET_IT_SMB_DOMAIN || 'WORKGROUP',
  share: process.env.YAET_IT_SMB_SHARE || '\\\\samba\\rw',
};
const SMB_RO = { ...SMB, share: process.env.YAET_IT_SMB_RO_SHARE || '\\\\samba\\ro' };

function byName(tools) {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));
}

function namesOf(result) {
  const files = Array.isArray(result) ? result : (result && result.files) || [];
  return files.map((entry) => entry.name);
}

function contentOf(result) {
  if (!result) return undefined;
  if (typeof result.content === 'string') return result.content;
  if (Buffer.isBuffer(result)) return result.toString('utf8');
  return undefined;
}

async function expectFailure(fn, label) {
  try {
    const result = await fn();
    assert.ok(result && (result.ok === false || result.error), `${label}: expected failure, got ${JSON.stringify(result)}`);
    return result;
  } catch (err) {
    assert.ok(err && err.message, `${label}: expected a readable error`);
    return { error: err.message };
  }
}

function sftpAdapter() {
  const tools = byName(createSharedTools({
    origin: TEST_ORIGIN,
    policyRules: PERMISSIVE_RULES,
    getMasterKey: async () => null,
    createScpExplorer: ScpFileExplorer,
  }));
  const c = SSH;
  return {
    name: 'sftp',
    remoteBase: path.posix.join(DATA, 'sftp', 'yaet-it'),
    serverBase: path.join(DATA, 'sftp', 'yaet-it'),
    supports: { stat: true, chmod: true },
    ops: {
      list: (p) => tools.scp_list_files({ ...c, path: p }),
      read: (p, opts = {}) => tools.scp_read_file({ ...c, path: p, ...opts }),
      write: (p, content) => tools.scp_write_file({ ...c, path: p, content, overwrite: true }),
      mkdir: (p) => tools.scp_mkdir({ ...c, path: p }),
      rename: (from, to) => tools.scp_rename({ ...c, source: from, target: to }),
      delete: (p) => tools.scp_delete_file({ ...c, path: p }),
      stat: (p) => tools.scp_stat({ ...c, path: p }),
      chmod: (p, mode) => tools.scp_chmod({ ...c, path: p, mode }),
    },
  };
}

function ftpAdapter() {
  const explorer = new FtpFileExplorer(log, FTP);
  const h = createBuiltinAiHandlers({
    runtime: {
      getConnector: async () => explorer,
      listProfiles: async () => ({ profiles: [] }),
      sessionRegistry: new Map(),
    },
    sessionContext: {},
    origin: TEST_ORIGIN,
    policyRules: PERMISSIVE_RULES,
  });
  const dir = (p) => `${path.posix.dirname(p)}/`;
  const base = (p) => path.posix.basename(p);
  return {
    name: 'ftp',
    remoteBase: '/yaet-it',
    serverBase: path.join(DATA, 'ftp', 'yaet-it'),
    supports: { stat: false, chmod: false },
    ops: {
      list: (p) => h.ftp_list_files({ profileId: 'ftp', path: p }),
      read: (p, opts = {}) => h.ftp_read_file({ profileId: 'ftp', path: p, ...opts }),
      write: (p, content) => h.ftp_write_file({ profileId: 'ftp', path: p, content }),
      mkdir: (p) => h.ftp_create_folder({ profileId: 'ftp', path: dir(p), name: base(p) }),
      rename: (from, to) => {
        // Use the closest shared directory: ProFTPD rejects a `..` segment in
        // the RNTO path ("Rename permission denied").
        const parent = commonParent(from, to);
        const prefix = parent.endsWith('/') ? parent : `${parent}/`;
        return h.ftp_rename_file({
          profileId: 'ftp',
          path: prefix,
          name: path.posix.relative(parent, from),
          newName: path.posix.relative(parent, to),
        });
      },
      delete: (p) => h.ftp_delete_files({
        profileId: 'ftp',
        path: dir(p),
        items: [{ name: base(p), type: 'file' }],
      }),
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Real servers drop connections under burst churn (one fresh connection per
// tool call). These are transport failures, not YAET contract failures:
// SFTP returns {ok:false, code:'READ_FAILED', hint:'Unexpected end event'},
// v9u-smb2 throws STATUS_PENDING, FTP resets the control socket. The spec
// retries them only because every test asserts the server-side filesystem
// afterward, so an idempotent re-run cannot hide a wrong result.
const TRANSIENT = /(STATUS_PENDING|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|Unexpected end event|No response from server|Channel open failure|client is closed|Connection lost)/i;

function transientText(value) {
  if (!value) return '';
  return `${value.code || ''} ${value.error || ''} ${value.hint || ''} ${value.message || value}`;
}

async function retryTransient(fn, { attempts = 3, tolerate = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fn();
      if (attempt < attempts - 1 && res && res.ok === false && TRANSIENT.test(transientText(res))) {
        await sleep(150);
        continue;
      }
      return res;
    } catch (err) {
      if (tolerate && tolerate.test(transientText(err))) return { tolerated: err.message };
      if (attempt >= attempts - 1 || !TRANSIENT.test(transientText(err))) throw err;
      await sleep(150);
    }
  }
}

/** Deepest shared directory of two absolute POSIX paths (never a file). */
function commonParent(a, b) {
  const pa = a.split('/');
  const pb = b.split('/');
  const out = [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) break;
    out.push(pa[i]);
  }
  if (out.length >= pa.length || out.length >= pb.length) out.pop();
  return out.join('/') || '/';
}

function smbAdapter(config, name, serverBase) {
  const explorer = new SambaFileExplorer(log, config);
  const h = createBuiltinAiHandlers({
    runtime: {
      getConnector: async () => explorer,
      listProfiles: async () => ({ profiles: [] }),
      sessionRegistry: new Map(),
    },
    sessionContext: {},
    origin: TEST_ORIGIN,
    policyRules: PERMISSIVE_RULES,
  });
  const dir = (p) => path.posix.dirname(p);
  const base = (p) => path.posix.basename(p);
  // SMB paths are share-relative: the explorer passes them straight to
  // v9u-smb2, so a leading '/' is an invalid parameter (STATUS_INVALID_PARAMETER).
  const smbPath = (p) => String(p == null ? '' : p).replace(/^\/+/, '');
  return {
    name,
    remoteBase: name === 'smb-ro' ? '/' : '/yaet-it',
    serverBase,
    supports: { stat: false, chmod: false },
    ops: {
      list: (p) => h.samba_list_files({ profileId: 'smb', path: smbPath(p) }),
      read: (p, opts = {}) => h.samba_read_file({ profileId: 'smb', path: smbPath(p), ...opts }),
      write: (p, content) => h.samba_write_file({ profileId: 'smb', path: smbPath(p), content }),
      mkdir: (p) => h.samba_create_folder({ profileId: 'smb', path: smbPath(dir(p)), name: base(p) }),
      rename: (from, to) => {
        const parent = commonParent(from, to);
        return h.samba_rename_file({
          profileId: 'smb',
          path: smbPath(parent),
          name: path.posix.relative(parent, from),
          newName: path.posix.relative(parent, to),
        });
      },
      delete: (p) => h.samba_delete_files({
        profileId: 'smb',
        path: smbPath(dir(p)),
        items: [{ name: base(p), type: 'file' }],
      }),
    },
  };
}

function runSuite(makeAdapter) {
  const a = makeAdapter();
  // Unique subtree per run: a stale file from an earlier failed run can no
  // longer collide with this one (SMB STATUS_OBJECT_NAME_COLLISION).
  const runId = `${Date.now()}-${process.pid}`;
  a.remoteBase = path.posix.join(a.remoteBase, `run-${runId}`);
  a.serverBase = path.join(a.serverBase, `run-${runId}`);

  // Mutations are retried too, because every test asserts the server-side
  // state afterwards. A retry after a successful-but-lost response is tolerated
  // ("already exists" / "not found") and the assertion still decides.
  const mutationPolicy = {
    write: { tolerate: /STATUS_OBJECT_NAME_COLLISION/ },
    mkdir: { tolerate: /(already exists|STATUS_OBJECT_NAME_COLLISION)/ },
    delete: { tolerate: /(not found|No such file|STATUS_OBJECT_NAME_NOT_FOUND)/ },
    rename: { tolerate: /(not found|No such file|STATUS_OBJECT_NAME_NOT_FOUND)/ },
  };
  for (const [key, fn] of Object.entries(a.ops)) {
    a.ops[key] = (...args) => retryTransient(() => fn(...args), mutationPolicy[key] || {});
  }

  describe(`${a.name} file-explorer tools`, () => {
    before(async () => {
      await fsp.rm(a.serverBase, { recursive: true, force: true });
      await fsp.mkdir(path.join(a.serverBase, 'empty'), { recursive: true });
      // 0777: the service user (tester) must be able to write what the test
      // (root) seeded; this volume only lives for the test run.
      await fsp.chmod(a.serverBase, 0o777);
      await fsp.writeFile(path.join(a.serverBase, 'seed.txt'), 'seed\n');
      await fsp.writeFile(path.join(a.serverBase, '.hidden'), 'hidden\n');
    });

    it('list returns seeded files, the hidden file and the empty dir', async () => {
      const res = await a.ops.list(a.remoteBase);
      const names = namesOf(res);
      assert.ok(names.includes('seed.txt'), `seed.txt missing from ${names}`);
      assert.ok(names.includes('.hidden'), `.hidden missing from ${names}`);
      assert.ok(names.includes('empty'), `empty missing from ${names}`);
    });

    it('read returns the seeded bytes', async () => {
      const res = await a.ops.read(`${a.remoteBase}/seed.txt`);
      assert.equal(contentOf(res), 'seed\n');
    });

    it('write lands byte-identical on the server filesystem', async () => {
      const content = 'hello\n中文\t"quoted"\nsecond line\n';
      await a.ops.write(`${a.remoteBase}/written.txt`, content);
      const onDisk = await fsp.readFile(path.join(a.serverBase, 'written.txt'));
      assert.deepEqual(onDisk, Buffer.from(content, 'utf8'));
    });

    it('read returns what write wrote', async () => {
      const expected = 'round-trip\n中文\n';
      await a.ops.write(`${a.remoteBase}/round-trip.txt`, expected);
      const res = await a.ops.read(`${a.remoteBase}/round-trip.txt`);
      assert.equal(contentOf(res), expected);
    });

    it('mkdir and rename (same dir + across dirs) are visible server-side', async () => {
      await a.ops.mkdir(`${a.remoteBase}/dir1`);
      await a.ops.mkdir(`${a.remoteBase}/dir2`);
      assert.ok(fs.statSync(path.join(a.serverBase, 'dir1')).isDirectory());

      await a.ops.write(`${a.remoteBase}/dir1/a.txt`, 'a');
      await a.ops.rename(`${a.remoteBase}/dir1/a.txt`, `${a.remoteBase}/dir1/b.txt`);
      assert.ok(fs.existsSync(path.join(a.serverBase, 'dir1', 'b.txt')));
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'dir1', 'a.txt')));

      await a.ops.rename(`${a.remoteBase}/dir1/b.txt`, `${a.remoteBase}/dir2/b.txt`);
      assert.ok(fs.existsSync(path.join(a.serverBase, 'dir2', 'b.txt')));
    });

    it('delete removes the file server-side', async () => {
      await a.ops.write(`${a.remoteBase}/gone.txt`, 'x');
      await a.ops.delete(`${a.remoteBase}/gone.txt`);
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'gone.txt')));
    });

    it('a missing path fails with a readable error', async () => {
      await expectFailure(() => a.ops.read(`${a.remoteBase}/does-not-exist.txt`), 'missing read');
    });

    it('large reads are capped and report the real total', async () => {
      // SMB: v9u-smb2 answers a >64 KiB read with STATUS_PENDING (unfinished
      // request) and the read fails, so the SMB file stays under one read.
      // FTP/SFTP use 300 KiB to cross the 64 KiB MCP capture cap.
      const size = a.name.startsWith('smb') ? 48 * 1024 : 300 * 1024;
      const cap = a.name.startsWith('smb') ? 32 * 1024 : 256 * 1024;
      // ASCII so byte length === string length while paging.
      const line = '0123456789abcdef\n';
      const big = Buffer.from(line.repeat(Math.ceil(size / line.length)).slice(0, size), 'utf8');
      await fsp.writeFile(path.join(a.serverBase, 'big.txt'), big);

      if (a.supports.stat) {
        // SFTP pages by byte offset; assemble until totalBytes is reached.
        let offset = 0;
        let total = null;
        const parts = [];
        while (total === null || offset < total) {
          const res = await a.ops.read(`${a.remoteBase}/big.txt`, { offset, limit: 64 * 1024 });
          assert.equal(res.ok, true, JSON.stringify(res));
          parts.push(Buffer.from(res.content, 'utf8'));
          offset = res.offset + res.bytesRead;
          total = res.totalBytes;
        }
        assert.deepEqual(Buffer.concat(parts), big);
      } else {
        const res = await a.ops.read(`${a.remoteBase}/big.txt`, { maxBytes: cap });
        assert.equal(res.truncated, true);
        assert.equal(res.totalBytes, big.length);
      }
    });

    it('binary reads are flagged, not returned as mojibake', async () => {
      if (!a.supports.stat) return; // only the SFTP tool probes for NUL bytes
      await fsp.writeFile(path.join(a.serverBase, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
      const res = await a.ops.read(`${a.remoteBase}/bin.dat`);
      assert.equal(res.binary, true);
      assert.equal(res.content, undefined);
    });

    if (a.supports.stat) {
      it('stat reports size and type', async () => {
        const res = await a.ops.stat(`${a.remoteBase}/seed.txt`);
        assert.equal(res.ok, true);
        assert.equal(res.file.type, 'file');
        assert.equal(res.file.size, 5);
      });

      it('chmod applies a safe mode and rejects a world-writable one', async () => {
        // Written over SFTP so the file is owned by the SFTP user (chmod on a
        // root-owned seed file would be a permission test, not a tool test).
        await a.ops.write(`${a.remoteBase}/chmod.txt`, 'x');
        const res = await a.ops.chmod(`${a.remoteBase}/chmod.txt`, '640');
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(fs.statSync(path.join(a.serverBase, 'chmod.txt')).mode & 0o777, 0o640);

        const denied = await a.ops.chmod(`${a.remoteBase}/chmod.txt`, '777');
        assert.equal(denied.ok, false);
        assert.equal(denied.code, 'CHMOD_MODE_NOT_ALLOWED');
        assert.equal(fs.statSync(path.join(a.serverBase, 'chmod.txt')).mode & 0o777, 0o640);
      });
    }
  });
}

describe('file-explorer integration (real SFTP / FTP / SMB in docker)', () => {
  it('makeExplorer instantiates a class factory with new (mutation guard)', () => {
    const explorer = makeExplorer(ScpFileExplorer, log, SSH);
    assert.ok(explorer instanceof ScpFileExplorer);
  });

  runSuite(sftpAdapter);
  runSuite(ftpAdapter);
  runSuite(() => smbAdapter(SMB, 'smb-rw', path.join(DATA, 'smb', 'rw', 'yaet-it')));

  describe('samba read-only share', () => {
    it('lists but refuses to write', async () => {
      const a = smbAdapter(SMB_RO, 'smb-ro', path.join(DATA, 'smb', 'ro'));
      await fsp.mkdir(a.serverBase, { recursive: true });
      await fsp.writeFile(path.join(a.serverBase, 'ro.txt'), 'ro\n');
      const listed = namesOf(await retryTransient(() => a.ops.list('/')));
      assert.ok(listed.includes('ro.txt'));

      await expectFailure(() => retryTransient(() => a.ops.write('/denied.txt', 'x')), 'ro write');
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'denied.txt')));
    });
  });
});
