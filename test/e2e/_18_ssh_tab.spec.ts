import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';
import {execFileSync} from 'child_process';
import path from 'path';

/**
 * 18. SSH tab end-to-end against the containerized sshd (issue #284).
 *
 * `_16_plugin_terminal.spec.ts` only covers the failure path (127.0.0.1:1 ⇒ an
 * "ERROR:" notification). The path that actually broke on 2026-12-05 ("tab is
 * all black") is the successful one: connect, xterm renders the server output,
 * typing and pasting round-trip. That needs a real SSH server, so this spec
 * drives the same OpenSSH container as the integration suite.
 *
 * Manual only (Electron + renderer + xterm, no CI containers):
 *
 *   npm run test:e2e:ssh:up        # docker compose ... up -d --build --wait sshd
 *   npm run test:e2e              # builds the renderer, runs playwright
 *   YAET_E2E_SSH_CONTAINER=1 xvfb-run npx playwright test test/e2e/_18_ssh_tab.spec.ts
 *   npm run test:e2e:ssh:down
 *
 * The sshd container is published on 127.0.0.1:2222 by
 * test/integration/docker-compose.e2e.yml because Electron runs on the host.
 * Credentials are the harness ones: tester / tester.
 *
 * Gated on YAET_E2E_SSH_CONTAINER like _17 is gated on its flag: without the
 * container these cases are a permanent red that hides every real failure.
 */

const ENABLED = !!process.env.YAET_E2E_SSH_CONTAINER;
const SSH_HOST = '127.0.0.1';
const SSH_PORT = process.env.YAET_E2E_SSH_PORT || '2222';
const SSH_USER = 'tester';
const SSH_PASSWORD = 'tester';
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

/** Run a shell command inside the sshd container (as root) to assert server state. */
function sshdExec(command: string): string {
  return execFileSync('docker', ['compose', ...COMPOSE, 'exec', '-T', 'sshd', 'sh', '-c', command], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Everything xterm currently shows, shadow DOM pierced (ViewEncapsulation.ShadowDom). */
function xtermText(mainWindow: Page): Promise<string> {
  return mainWindow.evaluate(() => {
    const root = document.querySelector('app-terminal')?.shadowRoot;
    if (!root) return '';
    return Array.from(root.querySelectorAll('.xterm-rows > div'))
      .map(row => row.textContent ?? '')
      .join('\n');
  });
}

async function waitForXterm(mainWindow: Page, needle: string | RegExp, timeout = 30000) {
  await expect.poll(() => xtermText(mainWindow), {timeout}).toMatch(needle);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

async function createSshProfile(mainWindow: Page, name: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /TERMINAL/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /SSH/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(SSH_HOST);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(SSH_PORT);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="login"]').fill(SSH_USER);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="password"]').fill(SSH_PASSWORD);

  await mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'}).click();
  await mainWindow.waitForTimeout(500);
}

/**
 * Pin the container key, create the profile, connect and wait for the shell
 * prompt. Returns the xterm surface, ready for typing.
 */
async function connectToSshd(mainWindow: Page, app: AppPage, name: string) {
  const {keyType, base64} = readSshdHostKey();
  await app.invoke('known-hosts.add', {host: SSH_HOST, port: Number(SSH_PORT), keyType, base64});

  await createSshProfile(mainWindow, name);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const xterm = mainWindow.locator('app-terminal .xterm');
  await expect(xterm).toBeVisible({timeout: 10000});

  // The first bytes in the buffer must come from the server shell, not from us:
  // sshd is configured with PrintMotd no and no Banner, so the prompt is the
  // server's first visible output. Everything later is matched by a random
  // marker, so a stale buffer from a previous run can never satisfy it.
  await waitForXterm(mainWindow, /[$#]\s*$/m);
  await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);

  await xterm.click();
  return xterm;
}

/** 4–8 KiB of hostile-but-ordinary text: CJK, quotes, tabs, emoji, short lines. */
function pasteText(): string {
  const lines = [
    '# YAET #284 e2e paste — byte-identical round trip',
    '中文段落：松江节点的 SSH 连接器把分片字节交给真 pty；「引号」与"双引号"必须原样落盘。',
    'quotes: \'single\' "double" `backtick` \\backslash\\ $dollar ${noExpansion} #hash %percent* (parens) [square] {curly}',
    'tabs→\tcol-a\tcol-b\t中文列\tend',
    'fullwidth+emoji：🙂 你好世界 ！￥（）《》？：；',
    'leading   spaces and trailing spaces   ',
    'numeric noise: 3.14159 1e10 -0 +0 0xdeadbeef 007',
  ];
  let out = `${lines.join('\n')}\n`;
  let i = 0;
  while (Buffer.byteLength(out, 'utf8') < 4600) {
    i += 1;
    out += `line ${String(i).padStart(4, '0')}\tvalue=${i * 7919}\t中文填充\t'${i}q'\tend\n`;
  }
  return out;
}

test.skip(!ENABLED, 'sshd container not started (see the compose command at the top of this file)');


test.describe('18. SSH tab against the containerized sshd', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('connects, renders the server shell and echoes a random marker', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = `E2E-${crypto.randomBytes(6).toString('hex')}`;
    await connectToSshd(mainWindow, app, 'SshE2E');

    await mainWindow.keyboard.type(`echo ${marker}`);
    await mainWindow.keyboard.press('Enter');

    // Twice: once as the local echo of the command line, once as the output
    // the server sent back. A single hit could just be the typed command.
    await expect.poll(async () => countOccurrences(await xtermText(mainWindow), marker), {timeout: 30000})
      .toBeGreaterThanOrEqual(2);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('a 4–8 KiB multiline paste reaches the server byte-identically', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await connectToSshd(mainWindow, app, 'SshPaste');

    const text = pasteText();
    const bytes = Buffer.from(text, 'utf8');
    expect(bytes.length).toBeGreaterThanOrEqual(4096);
    expect(bytes.length).toBeLessThanOrEqual(8192);
    const expectedSha = crypto.createHash('sha256').update(bytes).digest('hex');
    const target = `/tmp/yaet-e2e-paste-${crypto.randomBytes(4).toString('hex')}.txt`;

    // -echo keeps 4–8 KiB out of the xterm buffer; dd reads exactly the pasted
    // byte count and exits on its own (no EOF game). The rest of the line runs
    // after dd returns, so nothing is typed while the tty is still raw.
    // `printf` turns off bracketed paste first: bash's readline enables it, and
    // a bracketed paste would wrap the payload in ESC[200~ / ESC[201~, which dd
    // would happily count as bytes.
    await mainWindow.keyboard.type(
      `printf '\\033[?2004l'; stty -echo -icanon min 1 time 0; dd of=${target} bs=1 count=${bytes.length}; stty sane; sha256sum ${target}; wc -c < ${target}`);
    await mainWindow.keyboard.press('Enter');
    await mainWindow.waitForTimeout(300);

    // A real paste event on xterm's helper textarea: xterm's own paste handler
    // runs (newline normalization included), then onData → IPC → ssh2 → PTY.
    // keyboard.insertText does not reach xterm's input handler here.
    await mainWindow.evaluate((t) => {
      const root = document.querySelector('app-terminal')?.shadowRoot;
      const ta = root?.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
      if (!ta) throw new Error('xterm helper textarea not found');
      ta.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      ta.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true}));
    }, text);

    // sha256 + byte count is the byte-for-byte comparison (the same pair the
    // integration suite uses); cat-ing 8 KiB back through xterm would compare
    // wrapped screen rows, not bytes.
    await waitForXterm(mainWindow, new RegExp(expectedSha));
    await waitForXterm(mainWindow, new RegExp(`(^|\\n)\\s*${bytes.length}\\s*(\\n|$)`));
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('vi edits a remote file and writes it back', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = `VI-${crypto.randomBytes(6).toString('hex')}`;
    const target = `/tmp/yaet-e2e-vi-${crypto.randomBytes(4).toString('hex')}.txt`;
    await connectToSshd(mainWindow, app, 'SshVi');

    await mainWindow.keyboard.type(`vi ${target}`);
    await mainWindow.keyboard.press('Enter');
    // vi draws its tilde column / status line once the editor is up; typing
    // before that would be swallowed by the shell.
    await waitForXterm(mainWindow, /~|\[New File\]/);
    await mainWindow.waitForTimeout(400);

    await mainWindow.keyboard.press('i');
    await mainWindow.waitForTimeout(200);
    await mainWindow.keyboard.type(marker);
    await mainWindow.waitForTimeout(200);
    await mainWindow.keyboard.press('Escape');
    await mainWindow.waitForTimeout(200);
    await mainWindow.keyboard.type(':wq');
    await mainWindow.keyboard.press('Enter');
    // Back at the shell prompt: the write has completed.
    await waitForXterm(mainWindow, /[$#]\s*$/m);

    // Assert the file on the server, not the xterm buffer: the marker was also
    // visible while it was being typed into the vi buffer.
    await expect.poll(() => {
      try {
        return sshdExec(`cat ${target}`);
      } catch {
        return '';
      }
    }, {timeout: 20000}).toBe(marker);

    sshdExec(`rm -f ${target}`);
  });
});
