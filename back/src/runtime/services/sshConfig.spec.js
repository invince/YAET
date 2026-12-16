const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSshConfig, serializeSshConfig } = require('./sshConfig');

test('parseSshConfig maps Host blocks to candidates', () => {
  const hosts = parseSshConfig(`
# comment
Host web1
  HostName 10.0.0.1
  User alice
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host db1
  HostName=db.internal
  User bob
`);
  assert.equal(hosts.length, 2);
  assert.deepEqual(hosts[0], {
    alias: 'web1', hostName: '10.0.0.1', user: 'alice', port: 2222,
    identityFile: '~/.ssh/id_ed25519', proxyJump: undefined,
  });
  assert.equal(hosts[1].hostName, 'db.internal');
  assert.equal(hosts[1].port, undefined);
});

test('specific blocks beat Host * defaults; first specific value wins', () => {
  const hosts = parseSshConfig(`
Host *
  User defaultuser
  Port 22

Host web1
  HostName 10.0.0.1
  User first

Host web1
  User later
  Port 2200
`);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].user, 'first'); // first specific block wins over later blocks
  assert.equal(hosts[0].port, 2200); // specific beats the Host * default
});

test('wildcard and negated patterns are not imported as hosts', () => {
  const hosts = parseSshConfig(`
Host *.example.com !bastion
  User ops

Host real
  HostName 192.0.2.1
`);
  assert.deepEqual(hosts.map((h) => h.alias), ['real']);
});

test('ProxyJump is carried through; HostName defaults to the alias', () => {
  const hosts = parseSshConfig(`
Host bastion
  HostName jump.example.com

Host app
  ProxyJump bastion
`);
  const app = hosts.find((h) => h.alias === 'app');
  assert.equal(app.hostName, 'app');
  assert.equal(app.proxyJump, 'bastion');
});

test('serializeSshConfig round-trips through the parser', () => {
  const profiles = [{
    id: '1', name: 'web1',
    profileData: {
      SSH_TERMINAL: {
        host: '10.0.0.1', port: 2222, login: 'alice',
        privateKey: '~/.ssh/id_ed25519', jumperProfileId: '2',
      },
    },
  }];
  const text = serializeSshConfig(profiles, (id) => (id === '2' ? 'bastion' : null));
  assert.match(text, /Host web1/);
  assert.match(text, /ProxyJump bastion/);
  const [host] = parseSshConfig(text);
  assert.equal(host.hostName, '10.0.0.1');
  assert.equal(host.user, 'alice');
  assert.equal(host.port, 2222);
  assert.equal(host.identityFile, '~/.ssh/id_ed25519');
  assert.equal(host.proxyJump, 'bastion');
});

test('serializeSshConfig never writes inline key material', () => {
  const profiles = [{
    id: '1', name: 'k',
    profileData: { SSH_TERMINAL: { host: 'h', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc' } },
  }];
  const text = serializeSshConfig(profiles);
  assert.doesNotMatch(text, /BEGIN/);
  assert.doesNotMatch(text, /IdentityFile/);
});
