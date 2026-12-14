// Tests for the hooks' shared entry-point check: node --test .claude/hooks/entry.test.mjs
// Each hook's own test file also starts it through a symlinked directory (#22).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './entry.mjs';

test('isEntryPoint: the module itself, also through a symlinked file or directory; nothing else', () => {
  const self = new URL('./guard.mjs', import.meta.url).href;
  const path = fileURLToPath(self);
  const tmp = mkdtempSync(join(tmpdir(), 'entry-'));
  try {
    symlinkSync(path, join(tmp, 'guard.mjs'));
    symlinkSync(dirname(path), join(tmp, 'hooks'));
    assert.equal(isEntryPoint(path, self), true);
    assert.equal(isEntryPoint(relative(process.cwd(), path), self), true);
    assert.equal(isEntryPoint(join(tmp, 'guard.mjs'), self), true);
    assert.equal(isEntryPoint(join(tmp, 'hooks', 'guard.mjs'), self), true);
    assert.equal(isEntryPoint(undefined, self), false);
    assert.equal(isEntryPoint('', self), false);
    assert.equal(isEntryPoint('/nonexistent/guard.mjs', self), false);
    assert.equal(isEntryPoint(join(tmp, 'hooks', 'stop-check.mjs'), self), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
