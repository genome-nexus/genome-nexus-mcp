import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide, fingerprint, tail } from './stop-check.mjs';

test('decide: on the loop guard pass it only warns, never blocks twice in a row', () => {
  assert.equal(decide({ stopHookActive: true, current: 'a', lastPass: 'b', cleanTree: false }), 'warn');
  assert.equal(decide({ stopHookActive: true, current: 'a', lastPass: 'a', cleanTree: false }), 'allow');
});

test('decide: allows when nothing changed since the last pass', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'a', cleanTree: false }), 'allow');
});

test('decide: blocks on a change since the last pass', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'b', cleanTree: true }), 'block');
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: '', cleanTree: false }), 'block');
});

test('decide: a first run with src/ and test/ as at HEAD records without running', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: '', cleanTree: true }), 'record');
});

test('isEntryPoint: follows symlinks', async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { isEntryPoint } = await import('./stop-check.mjs');
  const self = new URL('./stop-check.mjs', import.meta.url).href;
  const tmp = mkdtempSync(join(tmpdir(), 'stop-'));
  try {
    symlinkSync(fileURLToPath(self), join(tmp, 'stop-check.mjs'));
    assert.equal(isEntryPoint(join(tmp, 'stop-check.mjs'), self), true);
    assert.equal(isEntryPoint(undefined, self), false);
    assert.equal(isEntryPoint(join(tmp, 'other.mjs'), self), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('fingerprint: changes with src/ and test/ contents, not with other files', () => {
  const root = mkdtempSync(join(tmpdir(), 'stop-check-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/a.ts'), 'one');
  const first = fingerprint(root);
  writeFileSync(join(root, 'README.md'), 'docs');
  assert.equal(fingerprint(root), first);
  writeFileSync(join(root, 'src/a.ts'), 'two');
  const second = fingerprint(root);
  assert.notEqual(second, first);
  writeFileSync(join(root, 'test/a.test.ts'), 'new');
  assert.notEqual(fingerprint(root), second);
});

test('tail: keeps the end of long output', () => {
  assert.equal(tail('abcdef', 3), '…def');
  assert.equal(tail('abc', 3), 'abc');
});
