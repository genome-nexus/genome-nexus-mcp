// Tests for the SessionStart dependency-install hook: node --test .claude/hooks/install-deps.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutGitEnv } from '../../test/support/git-env.mjs';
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

test('the hook runs when started through a symlinked project dir', () => {
  // A project whose lockfile matches the last install: the hook prints one line without running npm.
  // No output would mean main() never ran.
  const tmp = mkdtempSync(join(tmpdir(), 'install-deps-'));
  try {
    const project = join(tmp, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(join(project, 'node_modules'));
    writeFileSync(join(project, 'package-lock.json'), '{}');
    writeFileSync(join(project, '.claude/.deps-installed'), `${createHash('sha256').update('{}').digest('hex')}\n`);
    symlinkSync(dirname(fileURLToPath(import.meta.url)), join(tmp, 'hooks'));
    const out = execFileSync(process.execPath, [join(tmp, 'hooks', 'install-deps.mjs')], {
      encoding: 'utf8',
      env: withoutGitEnv({ CLAUDE_PROJECT_DIR: project }),
    });
    assert.equal(out, 'genome-nexus-mcp: dependencies up to date\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
