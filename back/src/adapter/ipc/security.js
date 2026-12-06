const { ipcMain } = require('electron');
const { SecurityService, decrypt, encrypt } = require('../../runtime/services/secretService');
const { ConfigService } = require('../../runtime/services/configService');
const { createSecurityOps } = require('../../runtime/ops/security');
const { stampEncryptedPayload } = require('../../runtime/ops/config');

function initSecurityIpcHandler(log, platform) {
  const securityService = new SecurityService(log, platform ? platform.keyring : undefined);
  const configService = new ConfigService(log);
  const ops = createSecurityOps({ log, securityService, configService });

  // ── Key management (plaintext needed to store in OS keyring) ────────────

  ipcMain.handle('masterkey.save', async (event, password) => {
    log.info('master key saving...');
    await ops.save(password);
    event.sender.send('masterkey-changed');
  });

  ipcMain.handle('masterkey.exists', async () => ops.exists());

  ipcMain.handle('masterkey.delete', async (event) => {
    log.info('master key deleting...');
    await ops.remove();
    event.sender.send('masterkey-changed');
  });

  ipcMain.handle('masterkey.match', async (_event, input) => ops.match(input));

  // ── Atomic master-key change with full re-encrypt ──────────────────────
  // The two-phase logic lives in runtime/ops/security so IPC and CLI share it.
  ipcMain.handle('masterkey.change', async (event, { oldPassword, newPassword }) => {
    const result = await ops.change({ oldPassword, newPassword });
    if (result.ok) event.sender.send('masterkey-changed');
    return result;
  });

  // ── Crypto operations (key never leaves main process) ────────────────────

  ipcMain.handle('crypto.encrypt', async (_event, plaintext) => ops.encrypt(stampEncryptedPayload(plaintext)));

  ipcMain.handle('crypto.decrypt', async (_event, ciphertext) => ops.decrypt(ciphertext));

  // ── Ciphertext envelope status / upgrade (#305) ──────────────────────────
  // Reading v0/v1 works; this only exists so the UI can offer to move them to
  // the authenticated (v2) envelope instead of leaving CBC files on disk.

  ipcMain.handle('cipher.status', async () => ops.cipherStatus());

  ipcMain.handle('cipher.upgrade', async (event, options) => {
    const result = await ops.upgradeEnvelopes({ dryRun: !!(options && options.dryRun) });
    if (result.ok && !(options && options.dryRun)) event.sender.send('cipher-upgraded');
    return result;
  });
}

module.exports = { initSecurityIpcHandler, decrypt, encrypt };
