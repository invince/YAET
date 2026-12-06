const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installIpcAudit, callerFor } = require('./ipc');

function fakeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
  };
}

function lines(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('execution entry: ipc', () => {
  let tmp;
  let prevLog;
  let prevDisable;
  let prevHome;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-ipc-audit-'));
    prevLog = process.env.YAET_AUDIT_LOG_PATH;
    prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
    prevHome = process.env.YAET_HOME;
    process.env.YAET_AUDIT_LOG_PATH = path.join(tmp, 'audit.log');
    delete process.env.YAET_AUDIT_LOG_DISABLE;
    process.env.YAET_HOME = tmp;
  });

  afterEach(() => {
    if (prevLog === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevLog;
    if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
    if (prevHome === undefined) delete process.env.YAET_HOME; else process.env.YAET_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('audits an invoke handler as ingress + result sharing one requestId', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    ipcMain.handle('settings.save', async (_event, payload) => ({ ok: true }));

    await ipcMain.handlers.get('settings.save')({}, { profileId: 'home' });

    const entries = lines(process.env.YAET_AUDIT_LOG_PATH);
    const ingress = entries.find((e) => e.phase === 'ingress');
    const result = entries.find((e) => e.phase === 'result');
    assert.equal(entries.length, 2);
    assert.equal(ingress.caller, 'ipc');
    assert.equal(ingress.tool, 'settings.save');
    assert.equal(ingress.target, 'home');
    assert.equal(result.ok, true);
    assert.equal(result.requestId, ingress.requestId);
    assert.equal(typeof result.durationMs, 'number');
  });

  it('records a thrown handler as ok:false and rethrows', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    ipcMain.handle('profiles.save', async () => {
      const err = new Error('disk full');
      err.code = 'ENOSPC';
      throw err;
    });

    await assert.rejects(() => ipcMain.handlers.get('profiles.save')({}, {}), /disk full/);

    const result = lines(process.env.YAET_AUDIT_LOG_PATH).find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'ENOSPC');
  });

  it('never records credential-channel arguments', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    ipcMain.handle('masterkey.save', async () => true);

    await ipcMain.handlers.get('masterkey.save')({}, 'hunter2-secret-value');

    const ingress = lines(process.env.YAET_AUDIT_LOG_PATH).find((e) => e.phase === 'ingress');
    assert.equal(ingress.args, '[REDACTED]');
    assert.ok(!fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8').includes('hunter2'));
  });

  it('tags plugin channels with caller=plugin', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    assert.equal(callerFor('plugins.installExamples'), 'plugin');
    ipcMain.handle('plugins.enable', async () => ({ ok: true }));
    await ipcMain.handlers.get('plugins.enable')({}, { name: 'spice-remote-desktop' });

    const ingress = lines(process.env.YAET_AUDIT_LOG_PATH).find((e) => e.phase === 'ingress');
    assert.equal(ingress.caller, 'plugin');
  });

  it('refuses a privilege channel when the audit log cannot be written', async () => {
    const ipcMain = fakeIpcMain();
    const uninstall = installIpcAudit({ ipcMain, log: { error() {} } });
    let ran = false;
    ipcMain.handle('masterkey.change', async () => { ran = true; return { ok: true }; });

    // Point the log below a regular file: mkdir/append both fail with ENOTDIR.
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    await assert.rejects(
      () => ipcMain.handlers.get('masterkey.change')({}, { oldPassword: 'a', newPassword: 'b' }),
      (err) => err.code === 'AUDIT_UNAVAILABLE'
    );
    assert.equal(ran, false);
    uninstall();
  });

  it('still runs a non-privilege channel when the audit log cannot be written', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    let ran = false;
    ipcMain.handle('plugins.list', async () => { ran = true; return []; });

    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    const out = await ipcMain.handlers.get('plugins.list')({});
    assert.deepEqual(out, []);
    assert.equal(ran, true);
  });

  it('skips the noisy terminal/log channels but audits other listeners', async () => {
    const ipcMain = fakeIpcMain();
    installIpcAudit({ ipcMain, log: { error() {} } });
    ipcMain.on('terminal.input', () => {});
    ipcMain.on('session.close.custom', () => {});

    assert.equal(ipcMain.listeners.get('terminal.input').constructor.name, 'Function');
    assert.equal(ipcMain.listeners.get('session.close.custom').constructor.name, 'AsyncFunction');
  });

  it('is idempotent', () => {
    const ipcMain = fakeIpcMain();
    const first = installIpcAudit({ ipcMain });
    const second = installIpcAudit({ ipcMain });
    assert.equal(first, second);
    first();
  });

  it('is installed before the first handler registration in electronMain', () => {
    // Wrapping only affects handlers registered afterwards; installing it below
    // one registration would silently leave that channel unaudited.
    const source = fs.readFileSync(
      path.join(__dirname, '../../../host/electron/electronMain.js'),
      'utf8'
    );
    const installAt = source.indexOf('installIpcAudit({ ipcMain, log })');
    assert.ok(installAt > 0, 'electronMain must call installIpcAudit');
    const firstRegistration = source.search(/ipcMain\.(handle|on)\(/);
    assert.ok(firstRegistration > installAt, 'installIpcAudit must precede every ipcMain.handle/on');
  });
});
