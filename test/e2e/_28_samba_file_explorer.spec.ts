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
 * 28. Samba file explorer end-to-end against the containerized samba (issue #306, bundled half).
 *
 * Manual only (Electron + renderer + file list, no CI containers):
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait samba
 *   flock /tmp/yaet-e2e.lock -c 'YAET_E2E_FILE_CONTAINERS=1 xvfb-run -a npx playwright test test/e2e/_28_samba_file_explorer.spec.ts'
 *   docker compose -f test/integration/docker-compose.yml -f test/integration/docker-compose.e2e.yml down -v
 *
 * The samba container is published on 127.0.0.1:1445 by test/integration/docker-compose.e2e.yml.
 * Credentials: tester / tester. Shares: ro (read-only) and rw (writable).
 */

const ENABLED = !!process.env.YAET_E2E_FILE_CONTAINERS;
const SMB_HOST = '127.0.0.1';
const SMB_PORT = process.env.YAET_E2E_SMB_PORT || '1445';
const SMB_USER = 'tester';
const SMB_PASSWORD = 'tester';
const PASSWORD = 'test-password';

const REPO_ROOT = path.join(__dirname, '..', '..');
const COMPOSE = [
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.yml'),
  '-f', path.join(REPO_ROOT, 'test', 'integration', 'docker-compose.e2e.yml'),
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function smbExec(command: string): string {
  return execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'samba', 'sh', '-c', command], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function seedSmbFile(fileName: string, share: 'ro' | 'rw' = 'ro', content = fileName): void {
  const encoded = Buffer.from(content).toString('base64');
  smbExec(`echo ${encoded} | base64 -d > ${shellQuote(`/data/smb/${share}/${fileName}`)} && chown tester:tester ${shellQuote(`/data/smb/${share}/${fileName}`)}`);
}

function readSmbFile(fileName: string, share: 'ro' | 'rw' = 'rw'): string {
  return smbExec(`cat ${shellQuote(`/data/smb/${share}/${fileName}`)}`);
}

function tryReadSmbFile(fileName: string, share: 'ro' | 'rw' = 'rw'): string | null {
  try {
    return readSmbFile(fileName, share);
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rowByName(mainWindow: Page, name: string) {
  return mainWindow.locator('app-file-explorer tr.mat-mdc-row').filter({
    has: mainWindow.locator('td.name-cell', {hasText: new RegExp(`^\\s*${escapeRegExp(name)}\\s*$`)}),
  });
}

async function openRowMenu(mainWindow: Page, name: string) {
  const row = rowByName(mainWindow, name);
  await expect(row).toBeVisible({timeout: 20000});
  await row.getByRole('button').click();
  await expect(mainWindow.locator('.mat-mdc-menu-panel')).toBeVisible({timeout: 5000});
}

async function clickMenuItem(mainWindow: Page, text: string) {
  await mainWindow.locator('.mat-mdc-menu-panel button').filter({hasText: text}).first().click();
}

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

async function createSmbProfile(mainWindow: Page, name: string, share: 'ro' | 'rw') {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /FILE EXPLORER/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /SAMBA/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-samba-form input[formControlName="port"]').fill(SMB_PORT);
  await mainWindow.locator('app-samba-form input[formControlName="share"]').fill(`${SMB_HOST}/${share}`);
  await mainWindow.locator('app-samba-form input[formControlName="domain"]').fill('WORKGROUP');
  await mainWindow.locator('app-samba-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-samba-form app-auth-form input[formControlName="login"]').fill(SMB_USER);
  await mainWindow.locator('app-samba-form app-auth-form input[formControlName="password"]').fill(SMB_PASSWORD);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(500);
}

async function connectToSmbExplorer(mainWindow: Page, app: AppPage, name: string, share: 'ro' | 'rw') {
  const container = mainWindow.locator('app-file-explorer .file-explorer-container');
  await createSmbProfile(mainWindow, name, share);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const explorerContainer = mainWindow.locator('app-file-explorer .file-explorer-container');
  await expect(explorerContainer).toBeVisible({timeout: 25000});
  await expect(container).toBeVisible({timeout: 25000});
  return container;
}

test.skip(!ENABLED, 'file containers not started (see the compose command at the top of this file)');

test.describe('28. Samba file explorer against the containerized samba', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('lists the seeded file through the Samba explorer over the containerized samba', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(6).toString('hex');
    const fileName = `e2e-${marker}.txt`;
    seedSmbFile(fileName, 'ro', fileName);

    const container = await connectToSmbExplorer(mainWindow, app, 'SmbE2E', 'ro');
    await expect.poll(async () => (await container.innerText()).includes(fileName), {timeout: 45000}).toBe(true);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('downloads several selected files as a zip', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = crypto.randomBytes(4).toString('hex');
    const fileA = `e2e-dl-a-${marker}.txt`;
    const fileB = `e2e-dl-b-${marker}.txt`;
    seedSmbFile(fileA, 'rw', 'alpha');
    seedSmbFile(fileB, 'rw', 'beta');

    await connectToSmbExplorer(mainWindow, app, 'SmbDlE2E', 'rw');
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

  test('uploads a dropped file to the server', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-up-${crypto.randomBytes(6).toString('hex')}.txt`;
    const content = 'dropped-content';

    await connectToSmbExplorer(mainWindow, app, `U${marker()}`, 'rw');

    const dataTransfer = await mainWindow.evaluateHandle(({fileName, content}) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([content], fileName, {type: 'text/plain'}));
      return transfer;
    }, {fileName, content});
    await mainWindow.locator('app-file-explorer .table-container').dispatchEvent('drop', {dataTransfer});

    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 30000});
    await expect.poll(() => tryReadSmbFile(fileName, 'rw'), {timeout: 20000}).toBe(content);
  });

  test('double-click open downloads to temp and re-uploads on save', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const fileName = `e2e-open-${crypto.randomBytes(6).toString('hex')}.txt`;
    seedSmbFile(fileName, 'rw', 'v1');

    await connectToSmbExplorer(mainWindow, app, `O${marker()}`, 'rw');
    await expect(rowByName(mainWindow, fileName)).toBeVisible({timeout: 20000});
    await rowByName(mainWindow, fileName).dblclick();

    const localPath = await tempDownloadPath(mainWindow, fileName);
    await waitForLocalFile(localPath);
    await expect(mainWindow.locator('app-file-explorer mat-progress-bar')).toHaveCount(0, {timeout: 15000});

    await mainWindow.waitForTimeout(1000);
    fs.writeFileSync(localPath, 'v2');
    await expect.poll(() => readSmbFile(fileName, 'rw'), {timeout: 20000}).toBe('v2');
  });
});

function marker(): string {
  return crypto.randomBytes(3).toString('hex');
}
