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
