import { spawn, ChildProcess, execFileSync } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';
import http from 'http';

/**
 * S3 fixture for the external-plugin e2e specs (#306).
 *
 * Runs `moto.server` (S3-compatible) from the agent venv on a free loopback
 * port and seeds one bucket + one object with boto3 through that same
 * interpreter, so the plugin talks to a real S3 wire protocol instead of a stub.
 *
 * Docker images are NOT usable here: minio/minio and bytemark/webdav pulls are
 * rejected by the registry on this machine (verified).
 */

export const AGENT_BIN = '/home/invince/.venvs/agent/bin';
export const PYTHON_BIN = path.join(AGENT_BIN, 'python');

export function s3Available(): boolean {
  if (!fs.existsSync(PYTHON_BIN)) return false;
  try {
    execFileSync(PYTHON_BIN, ['-c', 'import moto, boto3'], { stdio: 'ignore', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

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

export type S3Server = {
  endpoint: string;
  bucket: string;
  seedKey: string;
  seedBody: string;
  stop: () => Promise<void>;
};

const ACCESS_KEY = 'yaet';
const SECRET_KEY = 'yaet';

function seed(port: number, bucket: string, key: string, body: string): void {
  const script = `
import boto3
s3 = boto3.client('s3', endpoint_url='http://127.0.0.1:${port}',
                  aws_access_key_id='${ACCESS_KEY}', aws_secret_access_key='${SECRET_KEY}',
                  region_name='us-east-1')
s3.create_bucket(Bucket='${bucket}')
s3.put_object(Bucket='${bucket}', Key='${key}', Body=${JSON.stringify(body)}.encode())
print('seeded')
`;
  execFileSync(PYTHON_BIN, ['-c', script], { timeout: 60000, stdio: 'pipe' });
}

function ping(endpoint: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(endpoint, { method: 'GET', timeout: 2000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('ping timeout')); });
    req.end();
  });
}

/**
 * Start moto and seed `<bucket>/<key>`. Resolves once the server answers.
 * Rejects (so the spec can skip) when the python side is unusable.
 */
export async function startS3(bucket: string, key: string, body: string): Promise<S3Server> {
  const port = await freePort();
  const child: ChildProcess = spawn(PYTHON_BIN, [
    '-m', 'moto.server', '-H', '127.0.0.1', '-p', String(port),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += String(d); });

  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25000;
  try {
    for (;;) {
      if (child.exitCode !== null) throw new Error(`moto.server exited (${child.exitCode}): ${stderr.slice(-400)}`);
      try {
        await ping(endpoint);
        break;
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`moto.server not ready on ${endpoint}: ${String(e)}\n${stderr.slice(-400)}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    seed(port, bucket, key, body);
  } catch (e) {
    child.kill('SIGKILL');
    throw e;
  }

  // Region + bucket survive on the command line; credentials are the moto defaults
  // the seed script used, so the profile form must submit the same pair.
  process.env.YAET_E2E_S3_ACCESS = process.env.YAET_E2E_S3_ACCESS || ACCESS_KEY;
  process.env.YAET_E2E_S3_SECRET = process.env.YAET_E2E_S3_SECRET || SECRET_KEY;

  const stop = () => new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
    setTimeout(resolve, 3000).unref?.();
  });

  return { endpoint, bucket, seedKey: key, seedBody: body, stop };
}

export function s3Credentials(): { accessKey: string; secretKey: string } {
  return {
    accessKey: process.env.YAET_E2E_S3_ACCESS || ACCESS_KEY,
    secretKey: process.env.YAET_E2E_S3_SECRET || SECRET_KEY,
  };
}
