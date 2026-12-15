import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dropGitEnv, withoutGitEnv } from '../../test/support/git-env.mjs';
import { decide, fingerprint, tail } from './stop-check.mjs';

// fingerprint() and the git calls below inherit process.env; a GIT_DIR from a git hook would point
// them at this repository instead of the temporary ones (#157).
dropGitEnv();

test('decide: on the loop guard pass it only warns, never blocks twice in a row', () => {
  assert.equal(decide({ stopHookActive: true, current: 'a', lastPass: 'b' }), 'warn');
  assert.equal(decide({ stopHookActive: true, current: 'a', lastPass: 'a' }), 'allow');
});

test('decide: allows when nothing changed since the last pass', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'a' }), 'allow');
});

test('decide: blocks on a change since the last pass', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: 'b' }), 'block');
});

test('decide: with no pass recorded it runs the check, even if src/ matches HEAD', () => {
  assert.equal(decide({ stopHookActive: false, current: 'a', lastPass: '' }), 'block');
});

test('the hook runs when started through a symlinked project dir', () => {
  // A project with package.json outside any git repository: fingerprint fails, so the hook reports
  // a skip without running npm. No output would mean main() never ran.
  const tmp = mkdtempSync(join(tmpdir(), 'stop-'));
  try {
    const project = join(tmp, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), '{}');
    symlinkSync(dirname(fileURLToPath(import.meta.url)), join(tmp, 'hooks'));
    // Without these, git could find a repository anyway (e.g. when run from a git hook) and the hook would run npm.
    const env = withoutGitEnv({ CLAUDE_PROJECT_DIR: project, GIT_CEILING_DIRECTORIES: tmp });
    const out = execFileSync(process.execPath, [join(tmp, 'hooks', 'stop-check.mjs')], { input: '{}', encoding: 'utf8', env });
    assert.match(JSON.parse(out).systemMessage, /^Stop hook skipped npm run check: /);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('fingerprint: changes with any file but the check\'s own outputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'stop-check-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/a.ts'), 'one');
  const first = fingerprint(root);
  writeFileSync(join(root, 'src/a.ts'), 'two');
  const second = fingerprint(root);
  assert.notEqual(second, first);
  writeFileSync(join(root, 'test/a.test.ts'), 'new');
  let last = fingerprint(root);
  assert.notEqual(last, second);
  // Non-ASCII names: git quotes them unless -z is used, which would hide their contents.
  const name = `src/${String.fromCodePoint(0xe9)}.ts`;
  for (const content of ['one', 'two']) {
    writeFileSync(join(root, name), content);
    const next = fingerprint(root);
    assert.notEqual(next, last, `${name} ${content}`);
    last = next;
  }
  // Package and tool config, scripts and JS anywhere (eslint .) can break the check too.
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'evals'));
  mkdirSync(join(root, 'docs'));
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.build.json', 'eslint.config.js', 'vitest.config.ts', 'scripts/x.mjs', 'evals/harness.mjs']) {
    writeFileSync(join(root, file), file);
    const next = fingerprint(root);
    assert.notEqual(next, last, file);
    last = next;
  }
  // Markdown too: the consistency tests read AGENTS.md, CLAUDE.md, .claude/**/*.md and docs/spec.md.
  mkdirSync(join(root, '.claude/rules'), { recursive: true });
  for (const file of ['AGENTS.md', 'CLAUDE.md', '.claude/rules/x.md', 'docs/spec.md', 'README.md']) {
    writeFileSync(join(root, file), file);
    const next = fingerprint(root);
    assert.notEqual(next, last, file);
    last = next;
  }
});

test('fingerprint: works with a nested repository, and ignores the check\'s own outputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'stop-check-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, 'a.ts'), 'one');
    // No .gitignore here: the hook must not depend on it for its own files.
    const first = fingerprint(root);
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude/.stop-check-pass'), 'pass');
    mkdirSync(join(root, 'coverage'));
    writeFileSync(join(root, 'coverage/vitest.json'), '{}');
    assert.equal(fingerprint(root), first);
    // git lists a nested repository as `vendor/`, a directory; reading it as a file threw (EISDIR).
    execFileSync('git', ['init', '-q', join(root, 'vendor')]);
    assert.notEqual(fingerprint(root), first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fingerprint: hashes symlinks by target, including dangling links and links to directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'stop-check-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'dir'));
    writeFileSync(join(root, 'dir/a.ts'), 'one');
    // A link to a directory threw EISDIR before it was hashed by target.
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'other/b.ts'), 'two');
    symlinkSync('dir', join(root, 'to-dir'));
    const before = fingerprint(root);
    unlinkSync(join(root, 'to-dir'));
    symlinkSync('other', join(root, 'to-dir'));
    const first = fingerprint(root);
    assert.notEqual(first, before, 'retargeting a link to a directory changes the fingerprint');
    symlinkSync('missing-1', join(root, 'dangling'));
    const second = fingerprint(root);
    assert.notEqual(second, first);
    unlinkSync(join(root, 'dangling'));
    symlinkSync('missing-2', join(root, 'dangling'));
    assert.notEqual(fingerprint(root), second, 'retargeting a dangling link changes the fingerprint');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tail: keeps the end of long output', () => {
  assert.equal(tail('abcdef', 3), '…def');
  assert.equal(tail('abc', 3), 'abc');
});
