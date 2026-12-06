/**
 * Execution context: requestId generation, AsyncLocalStorage nesting and
 * parentRequestId propagation.
 * Run: node --test back/src/runtime/execution/context.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createContext, withExecutionContext, currentRequestId } = require('./context');

describe('execution context', () => {
  it('generates a requestId matching the audit format', () => {
    const ctx = createContext({ source: 'mcp', actor: { kind: 'agent', id: 'a1' } });
    assert.match(ctx.requestId, /^req_[a-z0-9]+_[0-9a-f]{8}$/);
  });

  it('accepts an explicit requestId', () => {
    const ctx = createContext({ requestId: 'req_myid' });
    assert.equal(ctx.requestId, 'req_myid');
  });

  it('exposes the outer id as parentRequestId when contexts nest', async () => {
    const outer = createContext({ source: 'mcp', actor: { kind: 'agent', id: 'a1' } });
    await withExecutionContext(outer, async () => {
      assert.equal(currentRequestId(), outer.requestId);
      const inner = createContext({ source: 'mcp', actor: { kind: 'agent', id: 'a1' } });
      assert.equal(inner.parentRequestId, outer.requestId);
      await withExecutionContext(inner, async () => {
        assert.equal(currentRequestId(), inner.requestId);
      });
    });
  });

  it('restores currentRequestId() to null after exit', async () => {
    assert.equal(currentRequestId(), null);
    const ctx = createContext({ source: 'cli', actor: { kind: 'user', id: 'u1' } });
    await withExecutionContext(ctx, async () => {
      assert.equal(currentRequestId(), ctx.requestId);
    });
    assert.equal(currentRequestId(), null);
  });
});
