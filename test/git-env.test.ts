// test/support/git-env.mjs (#157): tests that start git drop the GIT_* variables a git hook sets.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { dropGitEnv, withoutGitEnv } from './support/git-env.mjs';

const hookEnv = {
  PATH: '/bin',
  GIT_DIR: '/repo/.git',
  GIT_WORK_TREE: '/repo',
  GIT_INDEX_FILE: '/repo/.git/index',
  GIT_: 'bare prefix',
  MY_GIT_DIR: 'kept: GIT_ not at the start',
  git_dir: 'kept: lower case',
};

describe('withoutGitEnv', () => {
  it('drops every GIT_* variable and keeps the rest', () => {
    expect(withoutGitEnv({}, hookEnv)).toEqual({ PATH: '/bin', MY_GIT_DIR: hookEnv.MY_GIT_DIR, git_dir: hookEnv.git_dir });
  });
  it('adds extra after dropping, GIT_* included, and leaves base alone', () => {
    const base = { ...hookEnv };
    expect(withoutGitEnv({ GIT_CEILING_DIRECTORIES: '/tmp', PATH: '/usr/bin' }, base)).toEqual({
      PATH: '/usr/bin',
      MY_GIT_DIR: hookEnv.MY_GIT_DIR,
      git_dir: hookEnv.git_dir,
      GIT_CEILING_DIRECTORIES: '/tmp',
    });
    expect(base).toEqual(hookEnv);
  });
  it('returns an empty object for an empty base', () => {
    expect(withoutGitEnv({}, {})).toEqual({});
  });
});

describe('dropGitEnv', () => {
  it('deletes GIT_* variables in place and returns the same object', () => {
    const env = { ...hookEnv };
    expect(dropGitEnv(env)).toBe(env);
    expect(env).toEqual({ PATH: '/bin', MY_GIT_DIR: hookEnv.MY_GIT_DIR, git_dir: hookEnv.git_dir });
  });
});

describe('git started with withoutGitEnv', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'git-env-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const other = join(tmp, 'other');
  const repo = join(tmp, 'repo');
  execFileSync('git', ['init', '-q', other], { env: withoutGitEnv() });
  execFileSync('git', ['init', '-q', repo], { env: withoutGitEnv() });
  const gitDir = (env: NodeJS.ProcessEnv) =>
    execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo, env, encoding: 'utf8' }).trim();
  // As a git hook would leave them: pointing at another repository.
  const hook = { PATH: process.env['PATH'], GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other };

  it('acts on the repository it runs in, not the one GIT_DIR names', () => {
    expect(gitDir(hook)).toBe(realpathSync(join(other, '.git')));
    expect(gitDir(withoutGitEnv({}, hook))).toBe(realpathSync(join(repo, '.git')));
  });
});

describe('stop-check.test.mjs with GIT_DIR set by a git hook', () => {
  // Its fingerprint tests run git and fingerprint() on inherited process.env, which the lint rule
  // can't see; before #157 they acted on the repository GIT_DIR names and failed.
  const tmp = mkdtempSync(join(tmpdir(), 'git-env-hook-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const other = join(tmp, 'other');
  execFileSync('git', ['init', '-q', other], { env: withoutGitEnv() });
  const file = fileURLToPath(new URL('../.claude/hooks/stop-check.test.mjs', import.meta.url));

  it('passes and leaves that repository alone', () => {
    const env = withoutGitEnv({ GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, '.git/index') });
    expect(() => execFileSync(process.execPath, ['--test', file], { env, encoding: 'utf8' })).not.toThrow();
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: other, env: withoutGitEnv(), encoding: 'utf8' });
    expect(status).toBe('');
  }, 60_000);
});
