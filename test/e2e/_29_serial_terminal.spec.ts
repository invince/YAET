import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import {spawn} from 'child_process';
import crypto from 'crypto';

/**
 * 29. Serial terminal against a pty pair (issue #306, bundled half).
 *
 * Gate: YAET_E2E_SERIAL=1. No container — the serial port is a pty pair owned by
 * the python fixture (master -> app slave -> xterm, app master <- fixture).
 *
 *   flock /tmp/yaet-e2e.lock -c 'YAET_E2E_SERIAL=1 xvfb-run -a npx playwright test test/e2e/_29_serial_terminal.spec.ts --reporter=list'
 */

const ENABLED = !!process.env.YAET_E2E_SERIAL;
const PY_BIN = '/home/invince/.venvs/agent/bin/python';
const BAUD_RATE = 115200;
const PASSWORD = 'test-password';

const SERIAL_PY = [
  'import os, pty, sys, select, termios, threading, fcntl, struct',
  'm, s = pty.openpty()',
  'try:',
  '    attrs = termios.tcgetattr(s)',
  '    attrs[3] |= termios.ECHO | termios.ICANON',
  '    termios.tcsetattr(s, termios.TCSANOW, attrs)',
  '    fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))',
  'except Exception as e:',
  '    print("SETUP_ERR", e, file=sys.stderr, flush=True)',
  'print(os.ttyname(s), flush=True)',
  'def forward():',
  '    while True:',
  '        chunk = os.read(0, 4096)',
  '        if not chunk: break',
  '        os.write(m, chunk)',
  'threading.Thread(target=forward, daemon=True).start()',
  'buf = b""',
  'while True:',
  '    r, _, _ = select.select([m], [], [], 0.2)',
  '    if not r: continue',
  '    try: data = os.read(m, 4096)',
  '    except OSError: break',
  '    if not data: break',
  '    buf += data.replace(b"\\r", b"\\n")',
  '    while b"\\n" in buf:',
  '        line, buf = buf.split(b"\\n", 1)',
  '        sys.stdout.write(line.decode("utf-8", "replace") + "\\n")',
  '        sys.stdout.flush()',
].join('\n');

interface SerialPty {
  slavePath: string;
  write: (data: string) => void;
  waitForLine: (re: RegExp) => Promise<string>;
  kill: () => void;
}

function startSerialPty(): Promise<SerialPty> {
  const child = spawn(PY_BIN, ['-c', SERIAL_PY], {stdio: ['pipe', 'pipe', 'pipe']});
  const lines: string[] = [];
  let buffer = '';
  const waiters: Array<(v: string) => void> = [];

  child.stdout!.on('data', (d: Buffer) => {
    buffer += d.toString('utf8');
    const parts = buffer.split('\n');
    buffer = parts.pop() || '';
    for (const p of parts) {
      if (!p) continue;
      lines.push(p);
      const w = waiters.shift();
      if (w) w(p);
    }
  });

  const waitForFirst = new Promise<string>((resolve) => {
    const t = setInterval(() => {
      if (lines.length >= 1) {
        clearInterval(t);
        resolve(lines[0]);
      }
    }, 20);
    setTimeout(() => { clearInterval(t); resolve(''); }, 10000);
  });

  const ptyPromise = waitForFirst.then((slavePath) => ({
    slavePath,
    write: (data: string) => { try { child.stdin!.write(data); } catch (e) { /* closed */ } },
    waitForLine: (re: RegExp) => new Promise<string>((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        const found = lines.find(l => re.test(l));
        if (found) return resolve(found);
        if (Date.now() - started > 20000) return reject(new Error(`serial pty: no line matching ${re} within 20s`));
        setTimeout(poll, 100);
      };
      poll();
    }),
    kill: () => { try { child.kill('SIGKILL'); } catch (e) { /* noop */ } },
  }));

  return ptyPromise;
}

async function xtermText(mainWindow: Page): Promise<string> {
  return mainWindow.evaluate(() => {
    const root = document.querySelector('app-terminal')?.shadowRoot;
    if (!root) return '';
    return Array.from(root.querySelectorAll('.xterm-rows > div'))
      .map(row => row.textContent ?? '')
      .join('\n');
  });
}

async function createSerialProfile(mainWindow: Page, slavePath: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill('SerE2E');
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /TERMINAL/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /Serial/i}).first().click();
  await mainWindow.waitForTimeout(200);

  const serialForm = mainWindow.locator('app-serial-profile-form');
  const pathInput = serialForm.locator('input[formControlName="path"]');
  await expect(pathInput).toBeVisible({timeout: 10000});
  await pathInput.fill(slavePath);
  await serialForm.locator('mat-select[formControlName="baudRate"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /115200/}).first().click();
  await mainWindow.waitForTimeout(200);
  await serialForm.locator('mat-select[formControlName="dataBits"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /8/}).first().click();
  await mainWindow.waitForTimeout(200);
  await serialForm.locator('mat-select[formControlName="stopBits"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /1/}).first().click();
  await mainWindow.waitForTimeout(200);
  await serialForm.locator('mat-select[formControlName="parity"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /None/}).first().click();
  await mainWindow.waitForTimeout(200);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(1500);
}

test.skip(!ENABLED, 'serial pty fixture not started (see the spec header)');

test.describe('29. Serial terminal against a pty pair', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  // FIXED (#306-era): two fixture bugs made this red while the product was fine:
  //  1. the python fixture used termios.tcsetattr(s, TIOCSWINSZ, [...4 elems]) —
  //     tcsetattr wants the 7-element termios struct, so it raised SETUP_ERR and
  //     printed it to STDOUT, where startSerialPty() took it as the slave path
  //     (now: fcntl.ioctl + errors on stderr only).
  //  2. phase 2 typed into the page without focusing xterm first — keystrokes
  //     never reached xterm's helper textarea, so nothing was written back to the
  //     pty master (now: xterm.click() + helper-textarea focus, like _18_ssh_tab).
  //  3. the master-side reader split lines on b"\n" only; xterm's Enter sends \r
  //     (now: \r is normalised to \n).
  // serial-terminal does NOT use context.knownHostsService (#311 stub) — only
  // ssh/telnet-style hosts do — so the child-process runtime is irrelevant here.
  test('echoes a marker written through the pty master and reads a typed command back', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const pty = await startSerialPty();
    await createSerialProfile(mainWindow, pty.slavePath);
    const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: /SerE2E/i});
    await expect(profileButton).toBeVisible({timeout: 10000});
    await profileButton.dblclick();
    await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 15000});
    const xterm = mainWindow.locator('app-terminal .xterm');
    await expect(xterm).toBeVisible({timeout: 20000});

    const marker = `SERIAL-${crypto.randomBytes(4).toString('hex')}`;
    await pty.write(`${marker}\r\n`);
    await expect.poll(async () => (await xtermText(mainWindow)).includes(marker), {timeout: 30000}).toBe(true);

    // Give xterm focus first (same as _18_ssh_tab: the typed keys must reach
    // xterm's helper textarea -> onData -> terminal.input -> session.write).
    await xterm.click();
    await mainWindow.evaluate(() => {
      const root = document.querySelector('app-terminal')?.shadowRoot;
      (root?.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null)?.focus();
    });

    await mainWindow.keyboard.type(`echo SERIAL-TX-${crypto.randomBytes(2).toString('hex')}`);
    await mainWindow.keyboard.press('Enter');
    const txMarker = /SERIAL-TX-[0-9a-f]+/;
    const line = await pty.waitForLine(txMarker);
    expect(line).toContain('SERIAL-TX-');
  });
});
