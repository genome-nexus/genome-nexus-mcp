import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide, fingerprint, tail } from './stop-check.mjs';

test('decide: never blocks twice in a row (loop guard)', () => {
  assert.equal(decide({ stopHookActive: true, current: 'a', lastPass: 'b' }), 'allow');
});

test('decide: allows when nothing changed since the last pass', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'a' }), 'allow');
});

test('decide: runs the check after a change', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'b' }), 'run');
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: '' }), 'run');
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
