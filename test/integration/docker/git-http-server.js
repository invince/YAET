/**
 * Minimal smart-HTTP Git server for the integration harness (#303).
 *
 * It is deliberately small: Basic auth in front, then git-http-backend does the
 * real work (it is the same CGI binary every `git clone http://...` talks to).
 * No framework, no dependency beyond the node runtime and git in the image.
 *
 * Environment:
 *   YAET_IT_GIT_ROOT      bare repositories directory (default /srv/git)
 *   YAET_IT_GIT_USER      Basic-auth user (default gituser)
 *   YAET_IT_GIT_PASSWORD  Basic-auth password (default gitpass)
 *   YAET_IT_GIT_PORT      listen port (default 8080)
 */
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = process.env.YAET_IT_GIT_ROOT || '/srv/git';
const USER = process.env.YAET_IT_GIT_USER || 'gituser';
const PASSWORD = process.env.YAET_IT_GIT_PASSWORD || 'gitpass';
const PORT = Number(process.env.YAET_IT_GIT_PORT || 8080);

function authorized(req) {
  const header = req.headers.authorization || '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return false;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  return decoded.slice(0, colon) === USER && decoded.slice(colon + 1) === PASSWORD;
}

function unauthorized(res) {
  res.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="yaet-integration"',
    'Content-Type': 'text/plain',
  });
  res.end('authentication required\n');
}

function cgiEnv(req, url) {
  const env = {
    GIT_PROJECT_ROOT: ROOT,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: url.pathname,
    QUERY_STRING: url.search ? url.search.slice(1) : '',
    REQUEST_METHOD: req.method,
    REMOTE_USER: USER,
    REMOTE_ADDR: req.socket.remoteAddress || '127.0.0.1',
    SERVER_PROTOCOL: `HTTP/${req.httpVersion}`,
    SERVER_NAME: req.headers.host || 'git-remote',
    GATEWAY_INTERFACE: 'CGI/1.1',
  };
  if (req.headers['content-type']) env.CONTENT_TYPE = req.headers['content-type'];
  if (req.headers['content-length']) env.CONTENT_LENGTH = req.headers['content-length'];
  if (req.headers['content-encoding']) env.HTTP_CONTENT_ENCODING = req.headers['content-encoding'];
  if (req.headers['git-protocol']) env.GIT_PROTOCOL = req.headers['git-protocol'];
  return env;
}

function handle(req, res) {
  if (!authorized(req)) return unauthorized(res);

  const url = new URL(req.url, 'http://localhost');
  const child = spawn('git', ['http-backend'], {
    env: { ...process.env, ...cgiEnv(req, url) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  req.pipe(child.stdin);

  child.on('error', (err) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`git http-backend failed: ${err.message}\n`);
  });

  child.on('close', (code) => {
    const raw = Buffer.concat(chunks);
    const split = raw.indexOf('\r\n\r\n') >= 0 ? raw.indexOf('\r\n\r\n') : raw.indexOf('\n\n');
    const separatorLength = raw.indexOf('\r\n\r\n') >= 0 ? 4 : 2;
    if (split < 0) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end(`git http-backend produced no CGI headers (exit ${code})\n`);
    }
    const headerLines = raw.subarray(0, split).toString('utf8').split(/\r?\n/);
    const body = raw.subarray(split + separatorLength);
    const headers = {};
    let status = 200;
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === 'status') {
        status = Number(value.split(' ')[0]) || 200;
      } else {
        headers[name] = value;
      }
    }
    res.writeHead(status, headers);
    res.end(body);
  });
}

http.createServer(handle).listen(PORT, '0.0.0.0', () => {
  console.log(`git smart-http listening on 0.0.0.0:${PORT}, root ${ROOT}`);
});
