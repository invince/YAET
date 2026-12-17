const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { getAppConfigPath } = require('../../runtime/services/envConfig');
const {
  collectFiles, buildArchive, restoreArchive, stampFor,
} = require('../../runtime/services/backupArchive');

/**
 * Settings backup IPC (E4). Thin dialog wrapper around
 * runtime/services/backupArchive: pick files, show a save/open dialog, do IO.
 *
 *   invoke 'setting.backup'         {items} -> {succeed, ok, ko}  (save .zip)
 *   invoke 'setting.backup.restore'  {}      -> {succeed, ok, ko}  (open .zip)
 *
 * Restored files are written back encrypted as they came; the app must be
 * restarted to reload them, which the renderer tells the user.
 */
function initSettingBackupIpcHandler(log, mainWindow) {
  ipcMain.handle('setting.backup', async (event, data) => {
    const items = (data && data.items) || [];
    const entries = collectFiles(getAppConfigPath(), items);
    if (items.length === 0) {
      return { succeed: false, ok: [], ko: ['no items selected'] };
    }
    if (entries.length === 0) {
      return { succeed: false, ok: [], ko: ['none of the selected files exist locally'] };
    }
    try {
      const buf = await buildArchive(entries);
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: 'Save settings backup',
        defaultPath: `yaet-backup-${stampFor(new Date())}.zip`,
        filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
      });
      if (canceled || !filePath) {
        return { succeed: false, ok: [], ko: ['cancelled'] };
      }
      fs.writeFileSync(filePath, buf);
      return { succeed: true, ok: [...entries.map((e) => '+' + e.name), 'saved: ' + filePath], ko: [] };
    } catch (err) {
      const msg = (err && err.message) || String(err);
      log.error('Backup failed:', msg);
      return { succeed: false, ok: [], ko: [msg] };
    }
  });

  ipcMain.handle('setting.backup.restore', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Restore settings backup',
      properties: ['openFile'],
      filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
    });
    if (canceled || !filePaths || filePaths.length === 0) {
      return { succeed: false, ok: [], ko: ['cancelled'] };
    }

    try {
      const buffer = fs.readFileSync(filePaths[0]);
      const result = await restoreArchive(buffer, getAppConfigPath());
      const ok = result.restored.map((name) => '<->' + name);
      if (result.backupDir) ok.push('previous files saved in ' + path.basename(result.backupDir));
      const ko = result.skipped.map((name) => 'skipped: ' + name);
      if (result.restored.length === 0) ko.push('nothing recognizable to restore');
      return { succeed: result.restored.length > 0, ok, ko };
    } catch (err) {
      const msg = (err && err.message) || String(err);
      log.error('Restore failed:', msg);
      return { succeed: false, ok: [], ko: [msg] };
    }
  });
}

module.exports = { initSettingBackupIpcHandler };
