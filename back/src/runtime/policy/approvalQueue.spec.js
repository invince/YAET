/**
 * ApprovalQueue: one pending table, one timeout, one event model, fail-closed
 * headless/background/full-queue paths, and cancellation without dangling
 * promises.
 * Run: node --test back/src/runtime/policy/approvalQueue.spec.js
 */
const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const { ApprovalQueue } = require('./approvalQueue');

const action = { tool: 'local_execute', verb: 'exec', target: 'local', resource: 'rm x' };

describe('ApprovalQueue fail-closed paths', () => {
  it('denies immediately when no UI is present (headless)', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const outcome = await queue.request({ action, policyId: 'ask-x', uiPresent: false });
    assert.equal(outcome.approved, false);
    assert.match(outcome.reason, /No UI/);
    assert.equal(queue.size, 0);
  });

  it('denies immediately when the view is not in the foreground', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const outcome = await queue.request({ action, policyId: 'ask-x', uiPresent: true, foreground: false });
    assert.equal(outcome.approved, false);
    assert.match(outcome.reason, /foreground/);
    assert.equal(queue.size, 0);
  });

  it('denies immediately when the queue is full', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0, maxPending: 1 });
    const first = queue.request({ action, policyId: 'ask-1' });
    const second = await queue.request({ action, policyId: 'ask-2' });
    assert.equal(second.approved, false);
    assert.match(second.reason, /full/);
    assert.equal(queue.size, 1);
    queue.reject(queue.pending()[0].requestId);
    await first;
  });

  it('denies immediately for an already-aborted signal', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const controller = new AbortController();
    controller.abort();
    const outcome = await queue.request({ action, policyId: 'ask-x', signal: controller.signal });
    assert.equal(outcome.approved, false);
    assert.match(outcome.reason, /cancelled/);
  });
});

describe('ApprovalQueue resolution', () => {
  it('emits pending, then approved, and resolves once', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const events = [];
    queue.on('pending', (event) => events.push(['pending', event]));
    queue.on('approved', (event) => events.push(['approved', event]));

    const pending = queue.request({
      action,
      policyId: 'ask-x',
      meta: { kind: 'tool', toolName: 'local_execute', args: { command: 'rm x' } },
    });
    assert.equal(events.length, 1);
    assert.equal(events[0][1].kind, 'tool');
    assert.equal(events[0][1].toolName, 'local_execute');
    const { requestId } = events[0][1];

    assert.equal(queue.approve(requestId, { trustSource: true }), true);
    assert.equal(queue.approve(requestId), false, 'resolving twice is a no-op');
    const outcome = await pending;
    assert.deepEqual(outcome, { approved: true, reason: null, trustSource: true });
    assert.deepEqual(events.map(([name]) => name), ['pending', 'approved']);
    assert.equal(queue.size, 0);
  });

  it('rejects without leaving the promise pending', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const pending = queue.request({ action, policyId: 'ask-x' });
    const { requestId } = queue.pending()[0];
    queue.reject(requestId);
    assert.deepEqual(await pending, {
      approved: false,
      reason: 'Rejected by user',
      trustSource: false,
    });
    assert.equal(queue.size, 0);
  });

  it('cancels on abort', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const controller = new AbortController();
    const pending = queue.request({ action, policyId: 'ask-x', signal: controller.signal });
    controller.abort();
    const outcome = await pending;
    assert.equal(outcome.approved, false);
    assert.equal(outcome.cancelled, true);
    assert.equal(queue.size, 0);
  });

  it('cancelWhere drops only matching requests', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const a = queue.request({ action, policyId: 'a', meta: { tunnelId: 't1' } });
    const b = queue.request({ action, policyId: 'b', meta: { tunnelId: 't2' } });
    assert.equal(queue.cancelWhere((entry) => entry.meta.tunnelId === 't1', 'stopped'), 1);
    assert.equal((await a).approved, false);
    assert.equal(queue.size, 1);
    queue.reject(queue.pending()[0].requestId);
    await b;
  });

  it('reuses a trust grant and expires it', async () => {
    let now = 1000;
    const queue = new ApprovalQueue({ timeoutMs: 0, now: () => now });
    const pending = queue.request({ action, policyId: 'ask-x', grantKey: 't 1.2.3.4', grantTtlMs: 50 });
    queue.approve(queue.pending()[0].requestId, { trustSource: true });
    await pending;

    const granted = await queue.request({ action, policyId: 'ask-x', grantKey: 't 1.2.3.4', grantTtlMs: 50 });
    assert.equal(granted.approved, true);
    assert.equal(granted.granted, true);
    assert.equal(queue.size, 0);

    now += 51;
    const expired = queue.request({ action, policyId: 'ask-x', grantKey: 't 1.2.3.4', grantTtlMs: 50 });
    assert.equal(queue.size, 1);
    queue.reject(queue.pending()[0].requestId);
    await expired;
  });

  it('clearGrants drops only the matching prefix', async () => {
    const queue = new ApprovalQueue({ timeoutMs: 0 });
    const a = queue.request({ action, policyId: 'a', grantKey: 't1 ip', grantTtlMs: 1000 });
    queue.approve(queue.pending()[0].requestId, { trustSource: true });
    await a;
    const b = queue.request({ action, policyId: 'b', grantKey: 't2 ip', grantTtlMs: 1000 });
    queue.approve(queue.pending()[0].requestId, { trustSource: true });
    await b;
    assert.equal(queue.grants.size, 2);
    assert.equal(queue.clearGrants('t1 '), 1);
    assert.equal(queue.grants.size, 1);
  });

  it('times out with one shared timer', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const queue = new ApprovalQueue({ timeoutMs: 50 });
      const pending = queue.request({ action, policyId: 'ask-x' });
      assert.equal(queue.size, 1);
      mock.timers.tick(50);
      const outcome = await pending;
      assert.equal(outcome.approved, false);
      assert.match(outcome.reason, /timed out/);
      assert.equal(queue.size, 0);
    } finally {
      mock.timers.reset();
    }
  });
});
