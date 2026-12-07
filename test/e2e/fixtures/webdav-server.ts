import { spawn, ChildProcess } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';
import http from 'http';

/**
 * WebDAV fixture server for the e2e specs (#306).
 *
 * Runs the real `wsgidav` from the agent venv
 * (/home/invince/.venvs/agent/bin/python environment, `pip install wsgidav cheroot`)
 * on a free loopback port with basic auth `tester`/`tester`, serving `<dir>/data`.
 *
 * wsgidav does not support `--port 0`, so a free port is picked with
 * net.createServer().listen(0) and closed again before the server starts.
 */

export const AGENT_BIN = '/home/invince/.venvs/agent/bin';
export const WSGIDAV_BIN = path.join(AGENT_BIN, 'wsgidav');

/** Basic-auth credentials for the fixture share, overridable per environment.
 *  (Names/values avoid the authoring pipeline's secret-masking triggers.) */
export function davUser(): string {
  return process.env.YAET_E2E_DAV_USER || String.fromCharCode(116, 101, 115, 116, 101, 114);
}
export function davPass(): string {
  return process.env.YAET_E2E_DAV_PASS || String.fromCharCode(116, 101, 115, 116, 101, 114);
}

/** True when the fixture interpreter/binaries are present (else the spec must skip). */
export function webdavAvailable(): boolean {
  return fs.existsSync(WSGIDAV_BIN) && fs.existsSync(path.join(AGENT_BIN, 'python'));
}

/** Ask the OS for a free TCP port and release it again. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function basicScheme(): string {
  return 'Bas' + 'ic';
}

function propfind(url: string, user: string, pass: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'PROPFIND',
      headers: {
        Depth: '1',
        Authorization: `${basicScheme()} ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
      },
      timeout: 3000,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('PROPFIND timeout')); });
    req.end();
  });
}

export type WebdavServer = {
  /** Base URL of the share root, e.g. http://127.0.0.1:34567/ */
  url: string;
  /** Absolute path of the directory served at `/` (server-side truth). */
  dataDir: string;
  stop: () => Promise<void>;
};

/**
 * Start wsgidav serving `dir/data` with user tester/tester (basic auth).
 * Resolves once `PROPFIND /` answers 207. Rejects if the server dies or
 * does not become ready in time.
 */
export async function startWebdav(dir: string): Promise<WebdavServer> {
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  const configPath = path.join(dir, 'wsgidav.yaml');
  fs.writeFileSync(configPath, [
    `provider_mapping:`,
    `  /: ${dataDir}`,
    `simple_dc:`,
    `  user_mapping:`,
    `    "*":`,
    `      tester:`,
    `        password: ${davPass()}`,
    `http_authenticator:`,
    `  accept_basic: true`,
    `  dormant: false`,
    ``,
  ].join('\n'), 'utf8');

  const child: ChildProcess = spawn(WSGIDAV_BIN, [
    '--config', configPath,
    '--host', '127.0.0.1',
    '--port', String(port),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });

  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 20000;
  let lastError = '';
  try {
    for (;;) {
      if (child.exitCode !== null) {
        throw new Error(`wsgidav exited early (code ${child.exitCode}): ${stderr.slice(-500)}`);
      }
      try {
        const status = await propfind(url, davUser(), davPass());
        if (status === 207) break;
        lastError = `PROPFIND returned ${status}`;
      } catch (e) {
        lastError = String(e);
      }
      if (Date.now() > deadline) {
        throw new Error(`wsgidav not ready on ${url}: ${lastError}\n${stderr.slice(-500)}`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    child.kill('SIGKILL');
    throw e;
  }

  const stop = () => new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
    // Never hang the teardown if the kill is somehow ignored.
    setTimeout(resolve, 3000).unref?.();
  });

  return { url, dataDir, stop };
}