/**
 * Pure remote-path helpers shared by the MCP/ACP/CLI adapters.
 * Run: node --test back/src/runtime/exec/pathUtil.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeRemotePath,
  isAbsoluteRemotePath,
  remoteDir,
  remoteParentDir,
  remoteBaseName,
  joinRemote,
} = require('./pathUtil');

describe('normalizeRemotePath', () => {
  it('maps empty/nullish input to root', () => {
    assert.equal(normalizeRemotePath(''), '/');
    assert.equal(normalizeRemotePath(null), '/');
    assert.equal(normalizeRemotePath(undefined), '/');
  });

  it('collapses duplicate and dot segments', () => {
    assert.equal(normalizeRemotePath('/a//b/./c'), '/a/b/c');
    assert.equal(normalizeRemotePath('a//b/./c'), 'a/b/c');
  });

  it('resolves .. without escaping absolute root', () => {
    assert.equal(normalizeRemotePath('/a/b/../c'), '/a/c');
    assert.equal(normalizeRemotePath('/..'), '/');
    assert.equal(normalizeRemotePath('/../../a'), '/a');
  });

  it('keeps leading .. for relative paths', () => {
    assert.equal(normalizeRemotePath('../x'), '../x');
    assert.equal(normalizeRemotePath('a/../../b'), '../b');
  });

  it('maps a lone dot to dot', () => {
    assert.equal(normalizeRemotePath('.'), '.');
  });
});

describe('isAbsoluteRemotePath', () => {
  it('detects a leading slash only', () => {
    assert.equal(isAbsoluteRemotePath('/a'), true);
    assert.equal(isAbsoluteRemotePath('a'), false);
    assert.equal(isAbsoluteRemotePath(null), false);
  });
});

describe('remoteDir', () => {
  it('normalizes and trims trailing slashes', () => {
    assert.equal(remoteDir('/a/b/'), '/a/b');
    assert.equal(remoteDir('a/b/'), 'a/b');
    assert.equal(remoteDir('/'), '/');
  });
});

describe('remoteParentDir', () => {
  it('walks one level up', () => {
    assert.equal(remoteParentDir('/a/b'), '/a');
    assert.equal(remoteParentDir('/a'), '/');
    assert.equal(remoteParentDir('/'), '/');
    assert.equal(remoteParentDir('a/b'), 'a');
  });

  it('returns dot for a single relative segment', () => {
    assert.equal(remoteParentDir('a'), '.');
  });
});

describe('remoteBaseName', () => {
  it('returns the final segment', () => {
    assert.equal(remoteBaseName('/a/b.txt'), 'b.txt');
    assert.equal(remoteBaseName('a/b/'), 'b');
    assert.equal(remoteBaseName('/'), '');
  });
});

describe('joinRemote', () => {
  it('joins without doubling slashes', () => {
    assert.equal(joinRemote('/a', 'b'), '/a/b');
    assert.equal(joinRemote('/', 'b'), '/b');
    assert.equal(joinRemote('.', 'b'), 'b');
    assert.equal(joinRemote('a', '/b'), 'a/b');
  });

  it('returns the directory for an empty name', () => {
    assert.equal(joinRemote('/a', ''), '/a');
    assert.equal(joinRemote('/a', null), '/a');
  });
});
