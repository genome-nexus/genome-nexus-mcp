// Tests for the SessionStart dependency-install hook: node --test .claude/hooks/install-deps.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastLine, needsInstall } from './install-deps.mjs';

test('needsInstall: nothing to do without a lockfile', () => {
  assert.equal(needsInstall({ lockHash: '', installedHash: '', hasNodeModules: false }), 'none');
});

test('needsInstall: current only when the lockfile matches and node_modules exists', () => {
  assert.equal(needsInstall({ lockHash: 'a', installedHash: 'a', hasNodeModules: true }), 'current');
  assert.equal(needsInstall({ lockHash: 'a', installedHash: 'a', hasNodeModules: false }), 'install');
  assert.equal(needsInstall({ lockHash: 'a', installedHash: 'b', hasNodeModules: true }), 'install');
  assert.equal(needsInstall({ lockHash: 'a', installedHash: '', hasNodeModules: true }), 'install');
});

test('lastLine: last non-empty line, capped', () => {
  assert.equal(lastLine('npm error code E404\nnpm error 404 Not Found\n\n'), 'npm error 404 Not Found');
  assert.equal(lastLine(''), '');
  assert.equal(lastLine('x'.repeat(300)).length, 200);
});
