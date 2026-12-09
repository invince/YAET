/**
 * Integration: real SFTP / FTP / SMB servers behind the file-explorer tools
 * (GitHub #282, extended for #301, #302 and #307).
 *
 * Not a unit test. The explorers are the production classes and the servers are
 * real (OpenSSH sftp subsystem, vsftpd, Samba) from docker-compose.integration.yml.
 * Every mutation — single file, recursive directory delete, batch copy/move and
 * recursive tree copy/move — is asserted against the server-side filesystem
 * through the shared `fe-data` volume (`/data`), not just against the tool's
 * return value. Unrelated siblings are checked after every destructive case.
 *
 * Run in containers:
 *   npm run test:integration:docker
 *
 * Known protocol differences (kept here so the next reader does not "fix" them):
 * - FTP: passive data ports are the fixed 30000-30010 range; paths are chrooted
 *   to the user's home, and rename/delete concatenate the parent path, so the
 *   adapter always passes a trailing slash.
 * - SMB: paths are share-relative and use `path.join` server-side. SHARE_PATH is
 *   `<host>/<share>` (or `\\host\share`); the backend splits it into a server and
 *   a share before connecting.
 * - FTP/SMB have no chmod or stat tool: permissions/metadata are asserted via
 *   the list entry (size/mtime) and chmod is SFTP-only by design.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

// Test-only credentials live in an encrypted, per-run profile store; the tools
// are called with profileId exactly like production (never host/password).
const MASTER_KEY = 'yaet-integration-master';
process.env.YAET_MASTER_KEY = MASTER_KEY;

const { createBuiltinAiHandlers } = require('../../../back/src/runtime/tools/builtin-ai');
const { createSCPTools, makeExplorer } = require('../../../back/src/runtime/tools/shared/scp');
const { ScpFileExplorer } = require('../../../plugins/scp-file-explorer/backend/scp');
const { createSocksServer } = require('../../../back/src/runtime/services/socksServer');
const { ProxyService } = require('../../../back/src/runtime/services/proxyService');
const { RuntimeAPI } = require('../../../back/src/runtime/core/runtimeAPI');
const { resolveAgentProfileConfig } = require('../../../back/src/runtime/credentials/credentialResolver');
const { getAppConfigPath } = require('../../../back/src/runtime/services/envConfig');
const { encryptString, decryptString } = require('../../../back/src/runtime/services/cipherFormat');
const ftpPlugin = require('../../../plugins/ftp-file-explorer/backend');
const sambaPlugin = require('../../../plugins/samba-file-explorer/backend');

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

// ── Real profile store (encrypted) ─────────────────────────────────────────
// The agent surface accepts only profileId/profileName. Mirror production by
// writing encrypted profiles.json/secrets.json under $YAET_HOME/.yaet and
// resolving through the real ConfigService + credential resolver.
const PROFILE = {
  sftp: 'it-sftp',
  ftp: 'it-ftp',
  smb: 'it-smb-rw',
  smbRo: 'it-smb-ro',
};

const INTEGRATION_SECRETS = {
  secrets: [
    { id: 'it-ssh-secret', secretType: 'LOGIN_PASSWORD', login: SSH.username, password: SSH.password },
    { id: 'it-ftp-secret', secretType: 'LOGIN_PASSWORD', login: FTP.user, password: FTP.password },
    { id: 'it-smb-secret', secretType: 'LOGIN_PASSWORD', login: SMB.username, password: SMB.password },
  ],
};

function writeIntegrationProfiles() {
  const dir = getAppConfigPath();
  fs.mkdirSync(dir, { recursive: true });
  const profiles = [
    {
      id: PROFILE.sftp, name: 'integration-sftp', profileType: 'SSH_TERMINAL',
      profileData: { SSH_TERMINAL: { host: SSH.host, port: SSH.port, authType: 'secret', secretId: 'it-ssh-secret' } },
    },
    {
      id: PROFILE.ftp, name: 'integration-ftp', profileType: 'FTP_FILE_EXPLORER',
      profileData: { FTP_FILE_EXPLORER: { host: FTP.host, port: FTP.port, authType: 'secret', secretId: 'it-ftp-secret' } },
    },
    {
      id: PROFILE.smb, name: 'integration-smb-rw', profileType: 'SAMBA_FILE_EXPLORER',
      profileData: { SAMBA_FILE_EXPLORER: { share: SMB.share, domain: SMB.domain, port: SMB.port, authType: 'secret', secretId: 'it-smb-secret' } },
    },
    {
      id: PROFILE.smbRo, name: 'integration-smb-ro', profileType: 'SAMBA_FILE_EXPLORER',
      profileData: { SAMBA_FILE_EXPLORER: { share: SMB_RO.share, domain: SMB_RO.domain, port: SMB_RO.port, authType: 'secret', secretId: 'it-smb-secret' } },
    },
  ];
  fs.writeFileSync(path.join(dir, 'profiles.json'), encryptString(JSON.stringify({ profiles }), MASTER_KEY));
  fs.writeFileSync(path.join(dir, 'secrets.json'), encryptString(JSON.stringify(INTEGRATION_SECRETS), MASTER_KEY));
}

writeIntegrationProfiles();

// The built-in-AI file tools resolve a live connector from the profile through
// runtime.getConnector(), so give them a real RuntimeAPI with the production
// plugin factories and config resolvers (no getExplorer injection).
const runtime = new RuntimeAPI(log, {
  decrypt: async (encrypted) => decryptString(encrypted, MASTER_KEY),
});
runtime.setSecretRepo(() => INTEGRATION_SECRETS);
runtime.setProxyRepo(() => ({ proxies: [] }));
runtime.registerConnector('FTP_FILE_EXPLORER', ftpPlugin.createConnector({}));
runtime.registerConfigResolver('FTP_FILE_EXPLORER', ftpPlugin.configResolver);
runtime.registerConnector('SAMBA_FILE_EXPLORER', sambaPlugin.createConnector({}));
runtime.registerConfigResolver('SAMBA_FILE_EXPLORER', sambaPlugin.configResolver);

const getMasterKey = async () => MASTER_KEY;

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
  // The scp_* tools resolve the encrypted profile by id — the production
  // credential path — and build the explorer from the resolved SSH config.
  const tools = byName(createSCPTools(getMasterKey, ScpFileExplorer));
  const dir = (p) => path.posix.dirname(p);
  const base = (p) => path.posix.basename(p);
  const profileId = PROFILE.sftp;
  // Folder delete / recursive copy / move have no agent tool; resolve the same
  // profile and use the production explorer class directly.
  const withExplorer = async (fn) => {
    const config = await resolveAgentProfileConfig({ profileId }, getMasterKey);
    return fn(new ScpFileExplorer(log, config));
  };
  return {
    name: 'sftp',
    remoteBase: path.posix.join(DATA, 'sftp', 'yaet-it'),
    serverBase: path.join(DATA, 'sftp', 'yaet-it'),
    supports: { stat: true, chmod: true, copyDir: true },
    ops: {
      list: (p) => tools.scp_list_files({ profileId, path: p }),
      read: (p, opts = {}) => tools.scp_read_file({ profileId, path: p, ...opts }),
      write: (p, content) => tools.scp_write_file({ profileId, path: p, content, overwrite: true }),
      mkdir: (p) => tools.scp_mkdir({ profileId, path: p }),
      rename: (from, to) => tools.scp_rename({ profileId, source: from, target: to }),
      delete: (p) => tools.scp_delete_file({ profileId, path: p }),
      deleteDir: (p) => withExplorer((e) => e.deleteFiles(dir(p), [{ name: base(p), type: 'folder' }])),
      copy: (fromDir, names, targetDir) => withExplorer((e) => e.copyFiles(fromDir, names, targetDir)),
      move: (fromDir, names, targetDir) => withExplorer((e) => e.moveFiles(fromDir, names, targetDir)),
      stat: (p) => tools.scp_stat({ profileId, path: p }),
      chmod: (p, mode) => tools.scp_chmod({ profileId, path: p, mode }),
    },
  };
}

function ftpAdapter() {
  const h = createBuiltinAiHandlers({
    runtime,
    sessionContext: {},
    origin: TEST_ORIGIN,
    policyRules: PERMISSIVE_RULES,
  });
  const dir = (p) => `${path.posix.dirname(p)}/`;
  const base = (p) => path.posix.basename(p);
  const withSlash = (p) => (p.endsWith('/') ? p : `${p}/`);
  const profileId = PROFILE.ftp;
  return {
    name: 'ftp',
    remoteBase: '/yaet-it',
    serverBase: path.join(DATA, 'ftp', 'yaet-it'),
    supports: { stat: false, chmod: false, copyDir: false },
    ops: {
      list: (p) => h.ftp_list_files({ profileId, path: p }),
      read: (p, opts = {}) => h.ftp_read_file({ profileId, path: p, ...opts }),
      write: (p, content) => h.ftp_write_file({ profileId, path: p, content }),
      mkdir: (p) => h.ftp_create_folder({ profileId, path: dir(p), name: base(p) }),
      rename: (from, to) => {
        // Use the closest shared directory: ProFTPD rejects a `..` segment in
        // the RNTO path ("Rename permission denied").
        const parent = commonParent(from, to);
        const prefix = parent.endsWith('/') ? parent : `${parent}/`;
        return h.ftp_rename_file({
          profileId,
          path: prefix,
          name: path.posix.relative(parent, from),
          newName: path.posix.relative(parent, to),
        });
      },
      delete: (p) => h.ftp_delete_files({
        profileId,
        path: dir(p),
        items: [{ name: base(p), type: 'file' }],
      }),
      deleteDir: (p) => h.ftp_delete_files({
        profileId,
        path: dir(p),
        items: [{ name: base(p), type: 'folder' }],
      }),
      // FTP concatenates the parent path, so all three arguments need a
      // trailing slash (same reason the existing rename/delete helpers do).
      copy: (fromDir, names, targetDir) => h.ftp_copy_files({
        profileId,
        path: withSlash(fromDir),
        names,
        targetPath: withSlash(targetDir),
      }),
      move: (fromDir, names, targetDir) => h.ftp_move_files({
        profileId,
        path: withSlash(fromDir),
        names,
        targetPath: withSlash(targetDir),
      }),
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Real servers drop connections under burst churn (one fresh connection per
// tool call). These are transport failures, not YAET contract failures:
// SFTP returns {ok:false, code:'READ_FAILED', hint:'Unexpected end event'},
// SMB can throw a pending-status error, FTP resets the control socket. The spec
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

function smbAdapter(profileId, name, serverBase) {
  const h = createBuiltinAiHandlers({
    runtime,
    sessionContext: {},
    origin: TEST_ORIGIN,
    policyRules: PERMISSIVE_RULES,
  });
  const dir = (p) => path.posix.dirname(p);
  const base = (p) => path.posix.basename(p);
  // SMB paths are share-relative; strip a leading '/' the same way the UI does.
  const smbPath = (p) => String(p == null ? '' : p).replace(/^\/+/, '');
  return {
    name,
    remoteBase: name === 'smb-ro' ? '/' : '/yaet-it',
    serverBase,
    supports: { stat: false, chmod: false, copyDir: true },
    ops: {
      list: (p) => h.samba_list_files({ profileId, path: smbPath(p) }),
      read: (p, opts = {}) => h.samba_read_file({ profileId, path: smbPath(p), ...opts }),
      write: (p, content) => h.samba_write_file({ profileId, path: smbPath(p), content }),
      mkdir: (p) => h.samba_create_folder({ profileId, path: smbPath(dir(p)), name: base(p) }),
      rename: (from, to) => {
        const parent = commonParent(from, to);
        return h.samba_rename_file({
          profileId,
          path: smbPath(parent),
          name: path.posix.relative(parent, from),
          newName: path.posix.relative(parent, to),
        });
      },
      delete: (p) => h.samba_delete_files({
        profileId,
        path: smbPath(dir(p)),
        items: [{ name: base(p), type: 'file' }],
      }),
      deleteDir: (p) => h.samba_delete_files({
        profileId,
        path: smbPath(dir(p)),
        items: [{ name: base(p), type: 'folder' }],
      }),
      copy: (fromDir, names, targetDir) => h.samba_copy_files({
        profileId,
        path: smbPath(fromDir),
        names,
        targetPath: smbPath(targetDir),
      }),
      move: (fromDir, names, targetDir) => h.samba_move_files({
        profileId,
        path: smbPath(fromDir),
        names,
        targetPath: smbPath(targetDir),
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
    deleteDir: { tolerate: /(not found|No such file|STATUS_OBJECT_NAME_NOT_FOUND)/ },
    rename: { tolerate: /(not found|No such file|STATUS_OBJECT_NAME_NOT_FOUND)/ },
    move: { tolerate: /(not found|No such file|STATUS_OBJECT_NAME_NOT_FOUND)/ },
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

    if (a.name === 'ftp') {
      it('renames a directory server-side', async () => {
        await a.ops.mkdir(`${a.remoteBase}/dir-ren-src`);
        assert.ok(fs.statSync(path.join(a.serverBase, 'dir-ren-src')).isDirectory());

        await a.ops.rename(`${a.remoteBase}/dir-ren-src`, `${a.remoteBase}/dir-ren-dst`);

        assert.ok(fs.statSync(path.join(a.serverBase, 'dir-ren-dst')).isDirectory());
        assert.ok(!fs.existsSync(path.join(a.serverBase, 'dir-ren-src')));
      });
    }

    it('delete removes the file server-side', async () => {
      await a.ops.write(`${a.remoteBase}/gone.txt`, 'x');
      await a.ops.delete(`${a.remoteBase}/gone.txt`);
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'gone.txt')));
    });

    it('delete removes an empty directory server-side', async () => {
      await a.ops.mkdir(`${a.remoteBase}/empty-del`);
      assert.ok(fs.statSync(path.join(a.serverBase, 'empty-del')).isDirectory());
      await a.ops.deleteDir(`${a.remoteBase}/empty-del`);
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'empty-del')));
    });

    it('delete removes a non-empty directory tree and leaves unrelated files', async () => {
      await a.ops.mkdir(`${a.remoteBase}/tree-del`);
      await a.ops.mkdir(`${a.remoteBase}/tree-del/nested`);
      await a.ops.write(`${a.remoteBase}/tree-del/top.txt`, 'top\n');
      await a.ops.write(`${a.remoteBase}/tree-del/nested/deep.txt`, 'deep\n');
      await a.ops.write(`${a.remoteBase}/tree-sibling.txt`, 'keep\n');

      await a.ops.deleteDir(`${a.remoteBase}/tree-del`);

      assert.ok(!fs.existsSync(path.join(a.serverBase, 'tree-del')));
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'tree-sibling.txt')),
        Buffer.from('keep\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'seed.txt')),
        Buffer.from('seed\n'),
      );
    });

    it('copy duplicates files without removing the sources or touching siblings', async () => {
      await a.ops.mkdir(`${a.remoteBase}/copy-src`);
      await a.ops.mkdir(`${a.remoteBase}/copy-dst`);
      await a.ops.write(`${a.remoteBase}/copy-src/one.txt`, 'one\n');
      await a.ops.write(`${a.remoteBase}/copy-src/two.txt`, 'two\n');
      await a.ops.write(`${a.remoteBase}/copy-sibling.txt`, 'keep\n');

      await a.ops.copy(`${a.remoteBase}/copy-src`, ['one.txt', 'two.txt'], `${a.remoteBase}/copy-dst`);

      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'copy-dst', 'one.txt')),
        Buffer.from('one\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'copy-dst', 'two.txt')),
        Buffer.from('two\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'copy-src', 'one.txt')),
        Buffer.from('one\n'),
      );
      assert.deepEqual(
        namesOf(await a.ops.list(`${a.remoteBase}/copy-dst`)).sort(),
        ['one.txt', 'two.txt'],
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'copy-sibling.txt')),
        Buffer.from('keep\n'),
      );
    });

    if (a.supports.copyDir) {
      it('recursive directory copy preserves the tree, bytes and the source', async () => {
        await a.ops.mkdir(`${a.remoteBase}/tree-copy`);
        await a.ops.mkdir(`${a.remoteBase}/tree-copy/nested`);
        await a.ops.write(`${a.remoteBase}/tree-copy/top.txt`, 'top\n');
        await a.ops.write(`${a.remoteBase}/tree-copy/nested/deep.txt`, 'deep\n');
        await a.ops.mkdir(`${a.remoteBase}/tree-copy-dst`);

        await a.ops.copy(`${a.remoteBase}`, ['tree-copy'], `${a.remoteBase}/tree-copy-dst`);

        assert.deepEqual(
          await fsp.readFile(path.join(a.serverBase, 'tree-copy-dst', 'tree-copy', 'top.txt')),
          Buffer.from('top\n'),
        );
        assert.deepEqual(
          await fsp.readFile(path.join(a.serverBase, 'tree-copy-dst', 'tree-copy', 'nested', 'deep.txt')),
          Buffer.from('deep\n'),
        );
        assert.deepEqual(
          await fsp.readFile(path.join(a.serverBase, 'tree-copy', 'nested', 'deep.txt')),
          Buffer.from('deep\n'),
        );
        assert.deepEqual(
          await fsp.readFile(path.join(a.serverBase, 'seed.txt')),
          Buffer.from('seed\n'),
        );
      });
    }

    it('move transfers files, removes the sources and leaves siblings', async () => {
      await a.ops.mkdir(`${a.remoteBase}/move-src`);
      await a.ops.mkdir(`${a.remoteBase}/move-dst`);
      await a.ops.write(`${a.remoteBase}/move-src/one.txt`, 'one\n');
      await a.ops.write(`${a.remoteBase}/move-src/two.txt`, 'two\n');
      await a.ops.write(`${a.remoteBase}/move-sibling.txt`, 'keep\n');

      await a.ops.move(`${a.remoteBase}/move-src`, ['one.txt', 'two.txt'], `${a.remoteBase}/move-dst`);

      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'move-dst', 'one.txt')),
        Buffer.from('one\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'move-dst', 'two.txt')),
        Buffer.from('two\n'),
      );
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'move-src', 'one.txt')));
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'move-src', 'two.txt')));
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'move-sibling.txt')),
        Buffer.from('keep\n'),
      );
    });

    it('move relocates a directory tree and removes the source', async () => {
      await a.ops.mkdir(`${a.remoteBase}/tree-move`);
      await a.ops.mkdir(`${a.remoteBase}/tree-move/nested`);
      await a.ops.write(`${a.remoteBase}/tree-move/top.txt`, 'top\n');
      await a.ops.write(`${a.remoteBase}/tree-move/nested/deep.txt`, 'deep\n');
      await a.ops.mkdir(`${a.remoteBase}/tree-move-dst`);

      await a.ops.move(`${a.remoteBase}`, ['tree-move'], `${a.remoteBase}/tree-move-dst`);

      assert.ok(!fs.existsSync(path.join(a.serverBase, 'tree-move')));
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'tree-move-dst', 'tree-move', 'top.txt')),
        Buffer.from('top\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'tree-move-dst', 'tree-move', 'nested', 'deep.txt')),
        Buffer.from('deep\n'),
      );
      assert.deepEqual(
        await fsp.readFile(path.join(a.serverBase, 'seed.txt')),
        Buffer.from('seed\n'),
      );
    });

    it('a missing path fails with a readable error', async () => {
      await expectFailure(() => a.ops.read(`${a.remoteBase}/does-not-exist.txt`), 'missing read');
    });

    it('large reads are capped and report the real total', async () => {
      // 300 KiB crosses the 64 KiB MCP capture cap so paging is exercised.
      const size = 300 * 1024;
      const cap = 256 * 1024;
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
  runSuite(() => smbAdapter(PROFILE.smb, 'smb-rw', path.join(DATA, 'smb', 'rw', 'yaet-it')));

  describe('sftp explorer through a real SOCKS5 proxy', () => {
    let socksServer;
    let socksPort;
    let observed;
    let remoteFile;

    before(async () => {
      observed = [];
      // The same loopback SOCKS5 server the telnet suite uses. It records the
      // CONNECT destination so the assertion proves the proxy was on the path.
      socksServer = createSocksServer(log, (host, port, clientSock) => {
        observed.push({ host, port });
        // ssh2 writes its banner as soon as the SOCKS reply lands; pause until
        // the upstream TCP connection is ready or that first write is lost.
        clientSock.pause();
        const upstream = net.connect(port, host, () => {
          clientSock.pipe(upstream).pipe(clientSock);
        });
        upstream.on('error', () => clientSock.destroy());
        clientSock.on('error', () => upstream.destroy());
      });
      await new Promise((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
      socksPort = socksServer.address().port;
    });

    after(async () => {
      if (socksServer) await new Promise((resolve) => socksServer.close(resolve));
    });

    const liveProxy = () => ({
      id: 'p1',
      name: 'integration-socks',
      type: 'SOCKS5',
      host: '127.0.0.1',
      port: socksPort,
    });

    // Mirrors fileExplorerBackendFactory: resolve the proxy socket first, then
    // hand it to the explorer as `config.sock` (ssh2 dials through it).
    async function readThroughProxy(proxy) {
      const proxyService = new ProxyService(log);
      const sock = await proxyService.createProxyConnection(
        proxy, SSH.host, SSH.port, () => ({ secrets: [] }), log,
      );
      const explorer = new ScpFileExplorer(log, { ...SSH, sock });
      return explorer.readFile(remoteFile);
    }

    it('routes SFTP through the proxy and returns the seeded bytes', async () => {
      const runId = `${Date.now()}-${process.pid}`;
      const serverDir = path.join(DATA, 'sftp', 'yaet-it', 'proxy', `run-${runId}`);
      const seed = 'proxy-seed\n中文\n';
      await fsp.mkdir(serverDir, { recursive: true });
      await fsp.writeFile(path.join(serverDir, 'seed.txt'), seed);
      remoteFile = path.posix.join(DATA, 'sftp', 'yaet-it', 'proxy', `run-${runId}`, 'seed.txt');

      const bytes = await retryTransient(() => readThroughProxy(liveProxy()));
      assert.deepEqual(bytes, Buffer.from(seed, 'utf8'));

      assert.ok(
        observed.some((seen) => seen.host === SSH.host && seen.port === SSH.port),
        `expected the proxy to see ${SSH.host}:${SSH.port}, saw ${JSON.stringify(observed)}`,
      );
    });

    it('an unavailable proxy fails without falling back to a direct connection', async () => {
      // A port that was just closed: the SSH fixture is reachable directly, so
      // a fallback would make this pass instead of fail.
      const deadPort = await new Promise((resolve) => {
        const probe = net.createServer();
        probe.listen(0, '127.0.0.1', () => {
          const { port } = probe.address();
          probe.close(() => resolve(port));
        });
      });
      await assert.rejects(
        () => readThroughProxy({ id: 'dead', type: 'SOCKS5', host: '127.0.0.1', port: deadPort }),
        /ECONNREFUSED|SOCKS|proxy|connect/i,
      );
    });
  });

  describe('samba read-only share', () => {
    it('lists but refuses to write', async () => {
      const a = smbAdapter(PROFILE.smbRo, 'smb-ro', path.join(DATA, 'smb', 'ro'));
      await fsp.mkdir(a.serverBase, { recursive: true });
      await fsp.writeFile(path.join(a.serverBase, 'ro.txt'), 'ro\n');
      const listed = namesOf(await retryTransient(() => a.ops.list('/')));
      assert.ok(listed.includes('ro.txt'));

      await expectFailure(() => retryTransient(() => a.ops.write('/denied.txt', 'x')), 'ro write');
      assert.ok(!fs.existsSync(path.join(a.serverBase, 'denied.txt')));
    });
  });
});
