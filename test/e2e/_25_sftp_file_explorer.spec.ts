import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';
import {execFileSync} from 'child_process';
import path from 'path';

/**
 * 25. SFTP file explorer end-to-end against the containerized sshd (issue #306, bundled half).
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
const SFTP_PATH = '/home/tester';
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

/** Seed a uniquely-named file into the sshd home dir before the spec connects. */
function seedSshdFile(fileName: string): void {
  execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'sshd', 'sh', '-c', `echo ${fileName} > /home/tester/${fileName}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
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

async function createSftpProfile(mainWindow: Page, name: string, password: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FILE EXPLORER/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /SFTP/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(SSH_HOST);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(SSH_PORT);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="path"]').fill(SFTP_PATH);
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

  await createSftpProfile(mainWindow, name, password);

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


test.describe('25. SFTP file explorer against the containerized sshd', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  // FIXME(#306): SCP over the same sshd lists the seeded file, SFTP shows an empty
  // tree (verified side by side on 2026-12-07). Root cause not yet found - the
  // difference is SftpService/`path` handling, not the connection.
  test('lists the seeded file through the SFTP explorer over the containerized sshd', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(6).toString('hex');
    const fileName = `e2e-${marker}.txt`;
    seedSshdFile(fileName);

    const container = await connectToSshdExplorer(mainWindow, app, 'Sfp1E2E', SSH_PASSWORD);
    await navigateToPath(mainWindow, SFTP_PATH);
    await expect.poll(async () => (await container.innerText()).includes(fileName), {timeout: 45000}).toBe(true);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('copies the current path to the system clipboard', async ({mainWindow, electronApp}) => {
    const app = new AppPage(mainWindow);
    const container = await connectToSshdExplorer(mainWindow, app, 'Sfp2E2E', SSH_PASSWORD);
    await expect(container).toBeVisible({timeout: 25000});
    await navigateToPath(mainWindow, SFTP_PATH);

    const breadcrumb = mainWindow.locator('app-file-explorer .path-breadcrumb');
    await expect(breadcrumb).toHaveText(SFTP_PATH);

    // A real subdirectory on the server, so the copied path is provably different
    // from the home directory the explorer opened with.
    const subDir = `${SFTP_PATH}/e2e-copypath-${crypto.randomBytes(4).toString('hex')}`;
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
    const container = await connectToSshdExplorer(mainWindow, app, 'SftpBadE2E', 'wrong-password');

    await expect(container).toContainText(/failed to load/i, {timeout: 30000});
    await expect(container).not.toContainText(/No files found/i);
    await expect(container).not.toContainText(/e2e-[0-9a-f]+\.txt/);
  });
});
