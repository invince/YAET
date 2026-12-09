import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';
import {execFileSync} from 'child_process';
import path from 'path';
import JSZip from 'jszip';
import {captureDownloads, capturedDownload, restoreDownloads} from './download-capture';

/**
 * 27. FTP file explorer end-to-end against the containerized proftpd (issue #306, bundled half).
 *
 * Manual only (Electron + renderer + file list, no CI containers):
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait ftp
 *   flock /tmp/yaet-e2e.lock -c 'YAET_E2E_FILE_CONTAINERS=1 xvfb-run -a npx playwright test test/e2e/_27_ftp_file_explorer.spec.ts'
 *   docker compose -f test/integration/docker-compose.yml -f test/integration/docker-compose.e2e.yml down -v
 *
 * The proftpd container is published on 127.0.0.1:2021 (control) + 127.0.0.1:30000-30010
 * (passive data) by test/integration/docker-compose.e2e.yml because Electron runs on the host.
 * If that passive range is already bound on the host, set YAET_E2E_FTP_PASSIVE_MIN / _MAX
 * (e.g. 40000 / 40010) for both the compose up and the spec run.
 * Credentials are the harness ones: tester / tester.
 *
 * Gated on YAET_E2E_FILE_CONTAINERS like _17 is gated on its flag: without the
 * containers these cases are a permanent red that hides every real failure.
 */

const ENABLED = !!process.env.YAET_E2E_FILE_CONTAINERS;
const FTP_HOST = '127.0.0.1';
const FTP_PORT = process.env.YAET_E2E_FTP_PORT || '2021';
const FTP_USER = 'tester';
const FTP_PASSWORD = 'tester';
const PASSWORD = 'test-password';

const REPO_ROOT = path.join(__dirname, '..', '..');
const COMPOSE = [
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.yml'),
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.e2e.yml'),
];

/** Seed a uniquely-named file into the proftpd chroot (tester's home) before connecting. */
function seedFtpFile(fileName: string): void {
  execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'ftp', 'sh', '-c', `echo ${fileName} > /data/ftp/${fileName}`], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Run a shell command inside the proftpd container (as root). */
function ftpExec(command: string): string {
  return execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'ftp', 'sh', '-c', command], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Seed a file with exact content into the proftpd chroot (tester's home). */
function writeFtpFile(fileName: string, content: string): void {
  const encoded = Buffer.from(content).toString('base64');
  ftpExec(`echo ${encoded} | base64 -d > ${shellQuote('/data/ftp/' + fileName)}`);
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

async function fileExplorerText(mainWindow: Page): Promise<string> {
  return mainWindow.locator('app-file-explorer .file-explorer-container').innerText();
}

async function createFtpProfile(mainWindow: Page, name: string, password: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FILE EXPLORER/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FTP/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-ftp-profile-form input[formControlName="host"]').fill(FTP_HOST);
  await mainWindow.locator('app-ftp-profile-form input[formControlName="port"]').fill(FTP_PORT);
  await mainWindow.locator('app-ftp-profile-form input[formControlName="path"]').fill('');
  await mainWindow.locator('app-ftp-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-ftp-profile-form app-auth-form input[formControlName="login"]').fill(FTP_USER);
  await mainWindow.locator('app-ftp-profile-form app-auth-form input[formControlName="password"]').fill(password);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(500);
}

async function connectToFtpExplorer(mainWindow: Page, app: AppPage, name: string, password: string) {
  const container = mainWindow.locator('app-file-explorer .file-explorer-container');
  await createFtpProfile(mainWindow, name, password);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const fileExplorer = mainWindow.locator('app-file-explorer');
  const explorerContainer = fileExplorer.locator('.file-explorer-container');
  await expect(explorerContainer).toBeVisible({timeout: 25000});
  await expect(container).toBeVisible({timeout: 25000});
  return container;
}

test.skip(!ENABLED, 'file containers not started (see the compose command at the top of this file)');


test.describe('27. FTP file explorer against the containerized proftpd', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('lists the seeded file through the FTP explorer over the containerized proftpd', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(6).toString('hex');
    const fileName = `e2e-${marker}.txt`;
    seedFtpFile(fileName);

    const container = await connectToFtpExplorer(mainWindow, app, 'FtpE2E', FTP_PASSWORD);
    await expect.poll(async () => (await container.innerText()).includes(fileName), {timeout: 45000}).toBe(true);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('downloads several selected files as a zip', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(4).toString('hex');
    const fileA = `e2e-dl-a-${marker}.txt`;
    const fileB = `e2e-dl-b-${marker}.txt`;
    writeFtpFile(fileA, 'alpha');
    writeFtpFile(fileB, 'beta');

    await connectToFtpExplorer(mainWindow, app, 'FtpDlE2E', FTP_PASSWORD);
    await captureDownloads(mainWindow);

    await rowByName(mainWindow, fileA).click();
    await rowByName(mainWindow, fileB).click({modifiers: ['Control']});
    await mainWindow.locator('app-file-explorer button[title="Download Selected"]').click();

    await expect.poll(async () => (await capturedDownload(mainWindow, 0))?.name, {timeout: 20000}).toBe('download.zip');
    const zipped = await capturedDownload(mainWindow, 0);
    const zip = await JSZip.loadAsync(Buffer.from(zipped!.bytes));
    expect(await zip.file(fileA)!.async('string')).toBe('alpha');
    expect(await zip.file(fileB)!.async('string')).toBe('beta');

    await restoreDownloads(mainWindow);
  });
});
