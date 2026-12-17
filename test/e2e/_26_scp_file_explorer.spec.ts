import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';
import {execFileSync} from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';
import {captureDownloads, capturedDownload, restoreDownloads} from './download-capture';

/**
 * 26. SCP file explorer end-to-end against the containerized sshd (issue #306, bundled half).
 *
 * `_16_plugin_terminal.spec.ts` only covers the terminal failure path. The file
 * explorers are the production path for "browse a remote folder": connect over
 * the same containerized sshd (127.0.0.1:2222) and prove the seeded server-side
 * file shows up in the renderer.
 *
 * Manual only (Electron + renderer + xterm, no CI containers):
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait sshd
 *   flock /tmp/yaet-e2e.lock -c 'YAET_E2E_SSH_CONTAINER=1 xvfb-run -a npx playwright test test/e2e/_25_sftp_file_explorer.spec.ts'
 *   docker compose -f test/integration/docker-compose.yml -f test/integration/docker-compose.e2e.yml down -v
 *
 * The sshd container is published on 127.0.0.1:2222 by
 * test/integration/docker-compose.e2e.yml because Electron runs on the host.
 * Credentials are the harness ones: tester / tester.
 *
 * Gated on YAET_E2E_SSH_CONTAINER like _18 is gated on its flag: without the
 * container these cases are a permanent red that hides every real failure.
 */

const ENABLED = !!process.env.YAET_E2E_SSH_CONTAINER;
const SSH_HOST = '127.0.0.1';
const SSH_PORT = process.env.YAET_E2E_SSH_PORT || '2222';
const SSH_USER = 'tester';
const SSH_PASSWORD = 'tester';
const SCP_PATH = '/home/tester';
const PASSWORD = 'test-password';

const REPO_ROOT = path.join(__dirname, '..', '..');
const COMPOSE = [
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.yml'),
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.e2e.yml'),
];

/**
 * The host key the running sshd container presents, read from the `ssh-keys`
 * volume. Pin it through the app's own known-hosts IPC (the production path)
 * instead of trusting on first use.
 */
function readSshdHostKey(): { keyType: string; base64: string } {
  const out = execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'sshd', 'cat', '/keys/ssh_host_ed25519_key.pub'], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  }).trim();
  const [keyType, base64] = out.split(/\s+/);
  if (!keyType || !base64) throw new Error(`sshd did not publish a usable host key: ${JSON.stringify(out)}`);
  return {keyType, base64};
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Run a shell command inside the sshd container (as root). */
function sshExec(command: string): string {
  return execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'sshd', 'sh', '-c', command], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Seed a uniquely-named file into the sshd home dir before the spec connects. */
function seedSshdFile(fileName: string): void {
  writeSshdFile(fileName, fileName);
}

/** Write exact content into the sshd home dir (base64 avoids shell quoting). */
function writeSshdFile(fileName: string, content: string): void {
  const encoded = Buffer.from(content).toString('base64');
  const target = shellQuote('/home/tester/' + fileName);
  // Own it as the login user: the explorer connects as tester, and a root-owned
  // file cannot be overwritten through SFTP (the edit-save would 500).
  sshExec(`echo ${encoded} | base64 -d > ${target} && chown tester:tester ${target}`);
}

function readSshdFile(fileName: string): string {
  return sshExec(`cat ${shellQuote('/home/tester/' + fileName)}`);
}

/** Same as readSshdFile, but null instead of throwing while the file is not there yet. */
function tryReadSshdFile(fileName: string): string | null {
  try {
    return readSshdFile(fileName);
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A file-explorer row whose name cell is exactly `name`. */
function rowByName(mainWindow: Page, name: string) {
  return mainWindow.locator('app-file-explorer tr.mat-mdc-row').filter({
    has: mainWindow.locator('td.name-cell', {hasText: new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`)}),
  });
}

async function openRowMenu(mainWindow: Page, name: string) {
  await rowByName(mainWindow, name).locator('button:has(mat-icon:text-is("more_vert"))').click();
}

async function clickMenuItem(mainWindow: Page, text: string) {
  await mainWindow.locator('.mat-mdc-menu-panel button').filter({hasText: text}).first().click();
}

/**
 * Where the renderer saves a downloaded file before opening it: the same
 * `<os temp>/yaet/downloads_<btoa(path)>` folder LocalFileWatcher uses. Writing
 * to it is how the test plays the external editor's save.
 */
async function tempDownloadPath(mainWindow: Page, fileName: string): Promise<string> {
  const currentPath = (await mainWindow.locator('app-file-explorer .path-breadcrumb').innerText()).trim();
  const folder = 'downloads_' + Buffer.from(currentPath, 'binary').toString('base64')
    .replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);
  return path.join(os.tmpdir(), 'yaet', folder, fileName);
}

async function waitForLocalFile(filePath: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!fs.existsSync(filePath)) throw new Error(`local temp file was not created: ${filePath}`);
}

/** Click the path breadcrumb, type a directory and commit (Enter) like a user. */
async function navigateToPath(mainWindow: Page, dirPath: string) {
  const breadcrumb = mainWindow.locator('app-file-explorer .path-breadcrumb');
  await expect(breadcrumb).toBeVisible({timeout: 10000});
  await breadcrumb.click();
  const input = mainWindow.locator('app-file-explorer .path-input');
  await expect(input).toBeVisible({timeout: 10000});
  await input.fill(dirPath);
  await mainWindow.keyboard.press('Enter');
}

async function fileExplorerText(mainWindow: Page): Promise<string> {
  return mainWindow.locator('app-file-explorer .file-explorer-container').innerText();
}

async function createScpProfile(mainWindow: Page, name: string, password: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FILE EXPLORER/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /SCP/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(SSH_HOST);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(SSH_PORT);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="path"]').fill(SCP_PATH);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="login"]').fill(SSH_USER);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="password"]').fill(password);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(500);
}

async function connectToSshdExplorer(mainWindow: Page, app: AppPage, name: string, password: string) {
  const {keyType, base64} = readSshdHostKey();
  await app.invoke('known-hosts.add', {host: SSH_HOST, port: Number(SSH_PORT), keyType, base64});

  await createScpProfile(mainWindow, name, password);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const fileExplorer = mainWindow.locator('app-file-explorer');
  const container = fileExplorer.locator('.file-explorer-container');
  await expect(fileExplorer).toBeVisible({timeout: 10000});
  await expect(container).toBeVisible({timeout: 25000});
  return container;
}

test.skip(!ENABLED, 'sshd container not started (see the compose command at the top of this file)');


test.describe('26. SCP file explorer against the containerized sshd', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('lists the seeded file through the SCP explorer over the containerized sshd', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(6).toString('hex');
    const fileName = `e2e-${marker}.txt`;
    seedSshdFile(fileName);

    const container = await connectToSshdExplorer(mainWindow, app, 'Sfp1E2E', SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);
    await expect.poll(async () => (await container.innerText()).includes(fileName), {timeout: 45000}).toBe(true);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('copies the current path to the system clipboard', async ({mainWindow, electronApp}) => {
    const app = new AppPage(mainWindow);
    const container = await connectToSshdExplorer(mainWindow, app, 'Scp2E2E', SSH_PASSWORD);
    await expect(container).toBeVisible({timeout: 25000});
    await navigateToPath(mainWindow, SCP_PATH);

    const breadcrumb = mainWindow.locator('app-file-explorer .path-breadcrumb');
    await expect(breadcrumb).toHaveText(SCP_PATH);

    // A real subdirectory on the server, so the copied path is provably different
    // from the home directory the explorer opened with.
    const subDir = `${SCP_PATH}/e2e-copypath-${crypto.randomBytes(4).toString('hex')}`;
    execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'sshd', 'sh', '-c', `mkdir -p ${subDir}`], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    await navigateToPath(mainWindow, subDir);
    await expect(breadcrumb).toHaveText(subDir);

    await mainWindow.locator('app-file-explorer .copy-path-button').click();

    // The click handler awaits the clipboard write, so poll instead of racing it.
    await expect.poll(
      async () => (await electronApp.evaluate(({clipboard}) => clipboard.readText())).trim(),
      {timeout: 10000},
    ).toBe(subDir);
    // and the clipboard must agree with what the panel shows
    expect(subDir).toBe((await breadcrumb.innerText()).trim());
  });

  test('a wrong password fails the listing instead of showing files', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);

    // A wrong password keeps the tab but the listing fails. The pane must say so
    // instead of rendering an empty folder, and must never list seeded files.
    const container = await connectToSshdExplorer(mainWindow, app, 'ScpBadE2E', 'wrong-password');

    await expect(container).toContainText(/failed to load/i, {timeout: 30000});
    await expect(container).not.toContainText(/No files found/i);
    await expect(container).not.toContainText(/e2e-[0-9a-f]+\.txt/);
  });

  test('creates, renames and deletes a folder on the server', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(4).toString('hex');
    const folder = `e2e-dir-${marker}`;
    const renamed = `${folder}-renamed`;

    await connectToSshdExplorer(mainWindow, app, `D${marker}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);

    await mainWindow.locator('app-file-explorer button:has(mat-icon:text-is("create_new_folder"))').click();
    const createDialog = mainWindow.locator('app-folder-name-dialog');
    await expect(createDialog).toBeVisible({timeout: 5000});
    await createDialog.locator('input').fill(folder);
    await createDialog.getByRole('button', {name: 'Create'}).click();
    await expect(rowByName(mainWindow, folder)).toBeVisible({timeout: 20000});
    expect(sshExec(`test -d ${shellQuote('/home/tester/' + folder)} && echo ok`)).toBe('ok');

    await openRowMenu(mainWindow, folder);
    await clickMenuItem(mainWindow, 'Rename');
    const renameDialog = mainWindow.locator('app-rename-dialog');
    await expect(renameDialog).toBeVisible({timeout: 5000});
    await renameDialog.locator('input').fill(renamed);
    await renameDialog.getByRole('button', {name: 'Rename'}).click();
    await expect(rowByName(mainWindow, renamed)).toBeVisible({timeout: 20000});
    expect(sshExec(`test -d ${shellQuote('/home/tester/' + renamed)} && echo ok`)).toBe('ok');

    // Native confirm() before the delete request.
    mainWindow.once('dialog', dialog => dialog.accept());
    await openRowMenu(mainWindow, renamed);
    await clickMenuItem(mainWindow, 'Delete');
    await expect(rowByName(mainWindow, renamed)).toHaveCount(0, {timeout: 20000});
    expect(sshExec(`test ! -e ${shellQuote('/home/tester/' + renamed)} && echo gone`)).toBe('gone');
  });

  test('edits a file in the in-app editor and the new content reaches the server', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-edit-${crypto.randomBytes(6).toString('hex')}.txt`;
    writeSshdFile(fileName, 'before-edit');

    await connectToSshdExplorer(mainWindow, app, `E${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);
    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 20000});

    await openRowMenu(mainWindow, fileName);
    await clickMenuItem(mainWindow, 'Edit');
    const editor = mainWindow.locator('app-file-editor-dialog');
    await expect(editor).toBeVisible({timeout: 10000});
    await editor.locator('textarea').fill('after-edit');
    await editor.getByRole('button', {name: 'Save'}).click();

    await expect.poll(() => readSshdFile(fileName), {timeout: 30000}).toBe('after-edit');
  });

  test('replays a .cast recording in the in-app replay dialog', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-replay-${crypto.randomBytes(6).toString('hex')}.cast`;
    const marker = 'replay-marker-' + crypto.randomBytes(4).toString('hex');
    const content = [
      JSON.stringify({version: 2, width: 80, height: 24, title: 'e2e'}),
      JSON.stringify([0, 'o', marker + '\r\n']),
      JSON.stringify([0.1, 'i', 'ignored\r']),
      JSON.stringify([0.2, 'o', 'second-line\r\n']),
    ].join('\n') + '\n';
    writeSshdFile(fileName, content);

    await connectToSshdExplorer(mainWindow, app, `R${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);
    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 20000});

    await openRowMenu(mainWindow, fileName);
    await clickMenuItem(mainWindow, 'Replay recording');

    const replay = mainWindow.locator('app-cast-replay-dialog');
    await expect(replay).toBeVisible({timeout: 10000});
    await expect(replay.locator('.xterm')).toContainText(marker, {timeout: 10000});
    await expect(replay.locator('.xterm')).toContainText('second-line');
    // input events are not replayed
    await expect(replay.locator('.xterm')).not.toContainText('ignored');
  });

  test('uploads a dropped file to the server', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-up-${crypto.randomBytes(6).toString('hex')}.txt`;
    const content = 'dropped-content';

    await connectToSshdExplorer(mainWindow, app, `U${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);

    const dataTransfer = await mainWindow.evaluateHandle(({fileName, content}) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([content], fileName, {type: 'text/plain'}));
      return transfer;
    }, {fileName, content});
    await mainWindow.locator('app-file-explorer .table-container').dispatchEvent('drop', {dataTransfer});

    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 30000});
    expect(readSshdFile(fileName)).toBe(content);

    const renamed = `renamed-${fileName}`;
    await openRowMenu(mainWindow, fileName);
    await clickMenuItem(mainWindow, 'Rename');
    const renameDialog = mainWindow.locator('app-rename-dialog');
    await expect(renameDialog).toBeVisible({timeout: 5000});
    await renameDialog.locator('input').fill(renamed);
    await renameDialog.getByRole('button', {name: 'Rename'}).click();
    await expect(rowByName(mainWindow, renamed)).toBeVisible({timeout: 20000});
    expect(readSshdFile(renamed)).toBe(content);

    mainWindow.once('dialog', dialog => dialog.accept());
    await openRowMenu(mainWindow, renamed);
    await clickMenuItem(mainWindow, 'Delete');
    await expect(rowByName(mainWindow, renamed)).toHaveCount(0, {timeout: 20000});
    expect(sshExec(`test ! -e ${shellQuote('/home/tester/' + renamed)} && echo gone`)).toBe('gone');
  });

  test('lists a directory and navigates into it and back', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const folder = `e2e-nav-${crypto.randomBytes(4).toString('hex')}`;
    const inner = `inner-${crypto.randomBytes(4).toString('hex')}.txt`;
    sshExec(`mkdir -p ${shellQuote('/home/tester/' + folder)}`);
    writeSshdFile(`${folder}/${inner}`, 'inner-content');

    await connectToSshdExplorer(mainWindow, app, `N${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);

    await expect(rowByName(mainWindow, folder)).toBeVisible({timeout: 20000});
    await rowByName(mainWindow, folder).dblclick();

    const breadcrumb = mainWindow.locator('app-file-explorer .path-breadcrumb');
    await expect(breadcrumb).toContainText(folder, {timeout: 20000});
    await expect(rowByName(mainWindow, inner)).toBeVisible({timeout: 20000});

    await mainWindow.locator('app-file-explorer button:has(mat-icon:text-is("arrow_upward"))').click();
    await expect(rowByName(mainWindow, folder)).toBeVisible({timeout: 20000});
  });

  test('downloads a single file and a zip of several', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(4).toString('hex');
    const fileA = `e2e-dl-a-${marker}.txt`;
    const fileB = `e2e-dl-b-${marker}.txt`;
    writeSshdFile(fileA, 'alpha');
    writeSshdFile(fileB, 'beta');

    await connectToSshdExplorer(mainWindow, app, `L${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);
    await captureDownloads(mainWindow);

    await openRowMenu(mainWindow, fileA);
    await clickMenuItem(mainWindow, 'Download');
    await expect.poll(async () => (await capturedDownload(mainWindow, 0))?.name, {timeout: 20000}).toBe(fileA);
    const single = await capturedDownload(mainWindow, 0);
    expect(Buffer.from(single!.bytes).toString('utf8')).toBe('alpha');

    await rowByName(mainWindow, fileA).click();
    await rowByName(mainWindow, fileB).click({modifiers: ['Control']});
    await mainWindow.locator('app-file-explorer button[title="Download Selected"]').click();

    await expect.poll(async () => (await capturedDownload(mainWindow, 1))?.name, {timeout: 20000}).toBe('download.zip');
    const zipped = await capturedDownload(mainWindow, 1);
    const zip = await JSZip.loadAsync(Buffer.from(zipped!.bytes));
    expect(await zip.file(fileA)!.async('string')).toBe('alpha');
    expect(await zip.file(fileB)!.async('string')).toBe('beta');

    await restoreDownloads(mainWindow);
  });

  test('creates a file and uploads its saved content', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-new-${crypto.randomBytes(6).toString('hex')}.txt`;

    await connectToSshdExplorer(mainWindow, app, `C${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);

    await mainWindow.locator('app-file-explorer button[title="Create File"]').click();
    const createDialog = mainWindow.locator('app-folder-name-dialog');
    await expect(createDialog).toBeVisible({timeout: 5000});
    await createDialog.locator('input').fill(fileName);
    await createDialog.getByRole('button', {name: 'Create'}).click();

    // The renderer writes an empty temp file and starts watching it, then hands
    // it to the OS editor. Play the editor: wait for the file, let the watch IPC
    // settle, then save content.
    const localPath = await tempDownloadPath(mainWindow, fileName);
    await waitForLocalFile(localPath);
    await mainWindow.waitForTimeout(1000);
    fs.writeFileSync(localPath, 'created-content');

    await expect.poll(() => tryReadSshdFile(fileName), {timeout: 20000}).toBe('created-content');
    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 20000});
  });

  test('double-click open downloads to temp and re-uploads on save', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-open-${crypto.randomBytes(6).toString('hex')}.txt`;
    writeSshdFile(fileName, 'v1');

    await connectToSshdExplorer(mainWindow, app, `O${crypto.randomBytes(3).toString('hex')}`, SSH_PASSWORD);
    await navigateToPath(mainWindow, SCP_PATH);
    await rowByName(mainWindow, fileName).dblclick();

    const localPath = await tempDownloadPath(mainWindow, fileName);
    await waitForLocalFile(localPath);
    // The progress bar must clear even if the native launcher is slow/hangs.
    await expect(mainWindow.locator('app-file-explorer mat-progress-bar')).toHaveCount(0, {timeout: 15000});

    await mainWindow.waitForTimeout(1000);
    fs.writeFileSync(localPath, 'v2');
    await expect.poll(() => readSshdFile(fileName), {timeout: 20000}).toBe('v2');
  });
});
