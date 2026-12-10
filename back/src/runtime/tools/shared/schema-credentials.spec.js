/**
 * Credential-blind agent contract: the shared tool surface must never expose
 * connection details or secrets. Agents reference a profile; the runtime
 * resolves host/user/password from the encrypted store.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSharedTools } = require('./index');

process.env.YAET_AUDIT_LOG_DISABLE = '1';

const FORBIDDEN = ['host', 'port', 'username', 'password', 'privateKey', 'secretId'];

test('no shared tool exposes manual-credential fields', () => {
  const unused = () => { throw new Error('schema only'); };
  const tools = createSharedTools({
    getMasterKey: unused,
    createSshSession: unused,
    createScpExplorer: unused,
    origin: { caller: 'test', uiPresent: false },
  });
  assert.equal(tools.length, 21);

  const offenders = [];
  for (const tool of tools) {
    const props = Object.keys(tool.inputSchema?.properties || {});
    const leak = props.filter((p) => FORBIDDEN.includes(p));
    if (leak.length) offenders.push(`${tool.name}: ${leak.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `tools must take a profile, not credentials:\n${offenders.join('\n')}`);
});

test('every shared tool names a profile selector or takes no connection arguments', () => {
  const unused = () => { throw new Error('schema only'); };
  const tools = createSharedTools({ getMasterKey: unused, createSshSession: unused, createScpExplorer: unused, origin: { caller: 'test', uiPresent: false } });
  const needsProfile = tools.filter((t) => /^(ssh_|scp_|session_attach)/.test(t.name));
  assert.ok(needsProfile.length >= 11, `only ${needsProfile.length} profile-driven tools`);

  for (const tool of needsProfile) {
    const props = Object.keys(tool.inputSchema?.properties || {});
    assert.ok(
      props.includes('profileId') || props.includes('profileName'),
      `${tool.name} must offer profileId/profileName`,
    );
  }
});

// ── #304: the schema is not the only gate — the runtime rejects manual fields ──
// Removing a field from a schema only stops well-behaved callers; an agent that
// was told about the old shape will just add it back. These call the handlers
// with the fields the schema no longer advertises.

const MANUAL = { host: '203.0.113.9', port: 22, username: 'root', password: 'hunter2', privateKey: '-----BEGIN' };

function refusal(result) {
  const text = JSON.stringify(result);
  const code = result?.code || result?.structuredContent?.code || result?.error?.code;
  return { code, text };
}

test('shared tools refuse manual connection fields at runtime', async () => {
  const unused = () => { throw new Error('must not be reached'); };
  const tools = createSharedTools({
    getMasterKey: unused,
    createSshSession: unused,
    createScpExplorer: unused,
    origin: { caller: 'test', uiPresent: false },
  });
  const byName = (name) => tools.find((t) => t.name === name);

  const cases = [
    ['ssh_execute', { ...MANUAL, command: 'id' }],
    ['ssh_sudo_execute', { ...MANUAL, command: 'id' }],
    ['scp_list_files', { ...MANUAL, path: '/' }],
    ['session_attach', { ...MANUAL }],
    ['yaet_known_hosts', { ...MANUAL, action: 'probe' }],
  ];

  for (const [name, args] of cases) {
    // Some handlers return a failure envelope, some throw — the contract is the
    // code, not the transport, so normalise both here.
    const result = await byName(name).handler(args).catch((err) => ({ code: err.code, error: err.message }));
    const { code, text } = refusal(result);
    assert.equal(code, 'MANUAL_CREDENTIALS_FORBIDDEN', `${name} let manual connection fields through: ${text}`);
    // It has to say what to do instead, and it must not echo the address back
    // (that is #274: the caller is not supposed to learn the host at all).
    assert.match(text, /profileId|profileName/, `${name} rejection must point at a profile`);
    assert.doesNotMatch(text, /203\.0\.113\.9/, `${name} rejection must not echo the host`);
    assert.doesNotMatch(text, /hunter2/, `${name} rejection must not echo the password`);
  }
});

test('a profile reference reaches the resolver instead of being refused', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-creds-'));
  const prevHome = process.env.YAET_HOME;
  process.env.YAET_HOME = home;
  const unused = () => { throw new Error('must not be reached'); };
  const tools = createSharedTools({
    getMasterKey: async () => 'k',
    createSshSession: unused,
    createScpExplorer: unused,
    origin: { caller: 'test', uiPresent: false },
  });
  const result = await tools.find((t) => t.name === 'ssh_execute')
    .handler({ profileId: 'p-nope', command: 'id' })
    .catch((err) => ({ code: err.code, error: err.message }));
  fs.rmSync(home, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.YAET_HOME; else process.env.YAET_HOME = prevHome;
  const { code } = refusal(result);
  // No credential store in this test, so it fails on the *profile* lookup — the
  // point is that it is not the manual-credential refusal.
  assert.notEqual(code, 'MANUAL_CREDENTIALS_FORBIDDEN');
});
