/**
 * Persistent grants: structured scopes, TTL, atomic file round-trip, revocation,
 * fail-closed corruption handling, and the "grant never overrides deny" floor.
 * Run: node --test back/src/runtime/policy/grants.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  GrantStore, scopeMatches, POLICY_GRANTS_FILE,
} = require('./grants');
const { decide } = require('./decide');
const { createAction } = require('./action');

const ORIGIN = { caller: 'test' };

describe('grants: scope matching', () => {
  it('matches structured profile/session/tunnel scopes', () => {
    assert.equal(scopeMatches('profile:p1#exec', { profileId: 'p1', verb: 'exec' }), true);
    assert.equal(scopeMatches('profile:p1#exec', { profileId: 'p2', verb: 'exec' }), false);
    assert.equal(scopeMatches('session:s1#session.send', { sessionId: 's1', verb: 'session.send' }), true);
    assert.equal(scopeMatches('tunnel:t1@1.2.3.4', { tunnelId: 't1', srcIP: '1.2.3.4' }), true);
    assert.equal(scopeMatches('tunnel:t1@1.2.3.4', { tunnelId: 't1', srcIP: '5.6.7.8' }), false);
  });

  it('matches path scopes as globs', () => {
    assert.equal(scopeMatches('path:/tmp/**', { path: '/tmp/a/b.txt' }), true);
    assert.equal(scopeMatches('path:/tmp/*.txt', { path: '/tmp/a.txt' }), true);
    assert.equal(scopeMatches('path:/tmp/*.txt', { path: '/tmp/sub/a.txt' }), false);
  });
});

describe('grants: persistent store', () => {
  let dir;
  let file;
  let now;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-grants-'));
    file = path.join(dir, POLICY_GRANTS_FILE);
    now = Date.parse('2026-12-05T16:00:00Z');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function store() {
    return new GrantStore({ filePath: file, now: () => now, log: { warn() {}, error() {} } });
  }

  it('persists a grant and reloads it in a new process', async () => {
    const first = store();
    await first.issue({ scope: 'tunnel:t1@1.2.3.4', policyId: 'ask-tunnel', ttlMs: 60_000, requestId: 'req_1' });
    assert.equal(first.find('tunnel:t1@1.2.3.4').scope, 'tunnel:t1@1.2.3.4');

    const second = store();
    await second.load();
    const grant = second.find({ tunnelId: 't1', srcIP: '1.2.3.4' });
    assert.ok(grant);
    assert.equal(grant.policyId, 'ask-tunnel');
    assert.equal(grant.requestId, 'req_1');
  });

  it('expires with the clock and prunes the file on load', async () => {
    const first = store();
    await first.issue({ scope: 'tunnel:t1@1.2.3.4', policyId: 'ask', ttlMs: 50 });

    now += 51;
    assert.equal(first.find('tunnel:t1@1.2.3.4'), null);

    const second = store();
    await second.load();
    assert.equal(second.list().length, 0);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(data.grants, []);
  });

  it('ttl 0 creates no grant and no file', async () => {
    const s = store();
    const grant = await s.issue({ scope: 'tunnel:t1@1.2.3.4', ttlMs: 0 });
    assert.equal(grant, null);
    assert.equal(s.list().length, 0);
    assert.equal(fs.existsSync(file), false);
  });

  it('revoke updates memory and the file immediately', async () => {
    const s = store();
    const grant = await s.issue({ scope: 'tunnel:t1@1.2.3.4', ttlMs: 60_000 });
    assert.equal(s.list().length, 1);
    await s.revoke(grant.id);
    assert.equal(s.list().length, 0);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(data.grants, []);
  });

  it('ignores a corrupt file', async () => {
    fs.writeFileSync(file, '{not json', 'utf8');
    const s = store();
    await s.load();
    assert.deepEqual(s.list(), []);
  });

  it('ignores a newer schema version', async () => {
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 99,
      grants: [{ id: 'g', scope: 'tunnel:t1@x', expiresAt: new Date(now + 1000).toISOString() }],
    }), 'utf8');
    const s = store();
    await s.load();
    assert.deepEqual(s.list(), []);
  });
});

describe('grants: decision floor', () => {
  const action = createAction('local_execute', { command: 'ls' }, ORIGIN);
  const askRule = [{ id: 'ask', decision: 'ask', reason: 'ask', match: { verb: 'exec' } }];
  const denyRule = [{ id: 'deny', decision: 'deny', reason: 'deny', match: { verb: 'exec' } }];
  const grants = { find: () => ({ id: 'g1', scope: 'profile:p1#exec' }) };

  it('relaxes an ask to allow', () => {
    const verdict = decide(action, askRule, { grants });
    assert.equal(verdict.decision, 'allow');
    assert.equal(verdict.policyId, 'grant:g1');
  });

  it('never overrides a deny', () => {
    const verdict = decide(action, denyRule, { grants });
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.policyId, 'deny');
  });
});
