// scripts/pr-size.mjs (#105): what counts toward AGENTS.md "Small PRs", and the count itself, on
// numstat text and on a throwaway git repository.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { classify, format, parseArgs, parseNumstat, prSize, tally } from '../scripts/pr-size.mjs';

describe('classify', () => {
  it.each([
    ['src/annotate.ts', true, 'src/'],
    ['test/annotate.test.ts', true, 'tests'],
    ['test/support/replay.ts', true, 'tests'],
    ['.claude/hooks/guard.test.mjs', true, 'tests'],
    ['docs/spec.md', true, 'docs'],
    ['AGENTS.md', true, 'docs'],
    ['.claude/skills/retro/SKILL.md', true, 'docs'],
    ['test/fixtures/README.md', true, 'docs'],
    ['scripts/pr-size.mjs', true, 'other'],
    ['evals/harness.ts', true, 'other'],
    ['package.json', true, 'other'],
    ['.github/workflows/ci.yml', true, 'other'],
    ['test/fixtures/upstream/www.genomenexus.org/x.json', false, 'fixtures'],
    ['test/behavior/tools.json', false, 'snapshots'],
    ['test/behavior/annotate_variant/braf.json', false, 'snapshots'],
    ['evals/questions.json', false, 'eval data'],
    ['evals/results/head.json', false, 'eval data'],
    ['dist/index.js', false, 'generated code'],
    ['coverage/vitest.json', false, 'generated code'],
    ['package-lock.json', false, 'lockfiles'],
    ['sub/yarn.lock', false, 'lockfiles'],
  ])('%s', (path, counted, group) => {
    expect(classify(path)).toEqual({ counted, group });
  });

  it('reads paths from the repository root, not by name alone', () => {
    expect(classify('src/test/fixtures/a.json')).toEqual({ counted: true, group: 'src/' });
    expect(classify('docs/evals/questions.json')).toEqual({ counted: true, group: 'docs' });
  });
});

describe('parseNumstat', () => {
  it('reads plain, binary and renamed records', () => {
    const text = '3\t1\tsrc/a.ts\0-\t-\tdocs/logo.png\0' + '2\t0\t\0src/old.ts\0src/new.ts\0' + '0\t0\t\0a b\tc.md\0d.md\0';
    expect(parseNumstat(text)).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1, binary: false },
      { path: 'docs/logo.png', added: 0, deleted: 0, binary: true },
      { path: 'src/new.ts', oldPath: 'src/old.ts', added: 2, deleted: 0, binary: false },
      { path: 'd.md', oldPath: 'a b\tc.md', added: 0, deleted: 0, binary: false },
    ]);
  });

  it('keeps a tab inside a path', () => {
    expect(parseNumstat('1\t1\tdocs/a\tb.md\0')).toEqual([{ path: 'docs/a\tb.md', added: 1, deleted: 1, binary: false }]);
  });

  it('reads an empty diff as no entries', () => {
    expect(parseNumstat('')).toEqual([]);
  });

  it('refuses output it does not understand', () => {
    expect(() => parseNumstat('src/a.ts\0')).toThrow(/Unexpected numstat record/);
    expect(() => parseNumstat('x\t1\tsrc/a.ts\0')).toThrow(/Unexpected numstat counts/);
    expect(() => parseNumstat('1\t1\t\0src/old.ts\0')).toThrow(/rename record/);
  });
});

describe('tally and format', () => {
  const entries = parseNumstat(
    [
      '10\t2\tsrc/a.ts',
      '5\t0\ttest/a.test.ts',
      '1\t1\tAGENTS.md',
      '4\t0\tpackage.json',
      '100\t50\ttest/fixtures/upstream/x.json',
      '7\t7\ttest/behavior/tools.json',
      '3\t0\tevals/questions.json',
      '20\t20\tpackage-lock.json',
      '-\t-\tdocs/logo.png',
      '',
    ].join('\0'),
  );

  it('adds added and deleted lines per area and per kind left out', () => {
    const t = tally(entries);
    expect(t.counted).toEqual({ lines: 23, added: 20, deleted: 3, files: 5 });
    expect(t.areas).toEqual({
      'src/': { lines: 12, files: 1 },
      tests: { lines: 5, files: 1 },
      docs: { lines: 2, files: 2 },
      other: { lines: 4, files: 1 },
    });
    expect(t.leftOut).toEqual({ lines: 207, files: 4 });
    expect(t.kinds).toEqual({
      fixtures: { lines: 150, files: 1 },
      snapshots: { lines: 14, files: 1 },
      'eval data': { lines: 3, files: 1 },
      'generated code': { lines: 0, files: 0 },
      lockfiles: { lines: 40, files: 1 },
    });
    expect(t.binary).toEqual(['docs/logo.png']);
  });

  it('prints the total, the areas, what was left out and the binary files', () => {
    const text = format(tally(entries), { base: 'origin/main', head: 'HEAD', mergeBase: 'abc1234' });
    expect(text).toBe(
      [
        'Changed lines, origin/main...HEAD (merge base abc1234), as AGENTS.md "Small PRs" counts them:',
        '  counted:  23  (+20 -3, 5 files)',
        '    src/            12  (1 file)',
        '    tests            5  (1 file)',
        '    docs             2  (2 files)',
        '    other            4  (1 file)',
        '  left out: 207  (4 files)',
        '    fixtures       150  (1 file)',
        '    snapshots       14  (1 file)',
        '    eval data        3  (1 file)',
        '    generated code   0  (0 files)',
        '    lockfiles       40  (1 file)',
        '  binary files, no line count: docs/logo.png',
        '',
      ].join('\n'),
    );
  });

  it('prints zeros and no binary line for an empty diff', () => {
    const text = format(tally([]), { base: 'b', head: 'h', mergeBase: 'm' });
    expect(text).toContain('  counted:  0  (+0 -0, 0 files)');
    expect(text).toContain('  left out: 0  (0 files)');
    expect(text).not.toContain('binary');
  });
});

describe('parseArgs', () => {
  it('defaults to origin/main and HEAD', () => {
    expect(parseArgs([])).toEqual({ base: 'origin/main', head: 'HEAD' });
  });
  it('takes --base and --head, with or without =', () => {
    expect(parseArgs(['--base', 'origin/claude/x', '--head=abc'])).toEqual({ base: 'origin/claude/x', head: 'abc' });
  });
  it('refuses a missing ref and unknown arguments', () => {
    expect(parseArgs(['--base'])).toEqual({ error: '--base needs a ref' });
    expect(parseArgs(['--base', '--head'])).toEqual({ error: '--base needs a ref' });
    expect(parseArgs(['--base='])).toEqual({ error: '--base needs a ref' });
    expect(parseArgs(['main'])).toEqual({ error: 'unknown argument: main' });
  });
  it('answers --help', () => {
    expect(parseArgs(['--help'])).toEqual({ help: true });
  });
});

describe('prSize on a git repository', () => {
  const repo = mkdtempSync(join(tmpdir(), 'pr-size-'));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  // Isolated from the user's git config (signing, identity) and from any GIT_DIR or GIT_WORK_TREE
  // in the environment (a git hook sets them), so every git call, prSize's too, stays in this repo.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');

  git('init', '-q', '-b', 'main');
  // So the rename test shows that prSize asks for rename detection (-M) itself.
  git('config', 'diff.renames', 'false');
  write('src/moved.ts', lines(30));
  write('test/behavior/tools.json', lines(5));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('branch', 'base');

  it('reports an empty diff as zero', () => {
    expect(prSize({ base: 'base', head: 'HEAD' }, repo, env)).toContain('  counted:  0  (+0 -0, 0 files)');
  });

  it('counts a rename by its changed lines, leaves out snapshots and names binary files', () => {
    git('mv', 'src/moved.ts', 'src/renamed.ts');
    write('src/renamed.ts', lines(29) + 'changed\n');
    write('test/behavior/tools.json', lines(5, 'new'));
    write('docs/logo.png', Buffer.from([0, 1, 2, 0, 255]));
    write('test/a.test.ts', lines(4));
    git('add', '.');
    git('commit', '-q', '-m', 'change');
    const text = prSize({ base: 'base', head: 'HEAD' }, repo, env);
    expect(text).toContain('  counted:  6  (+5 -1, 3 files)');
    expect(text).toMatch(/ {4}src\/ +2 {2}\(1 file\)/);
    expect(text).toMatch(/ {4}tests +4 {2}\(1 file\)/);
    expect(text).toMatch(/ {4}snapshots +10 {2}\(1 file\)/);
    expect(text).toContain('binary files, no line count: docs/logo.png');
  });

  it('fails on an unknown ref', () => {
    expect(() => prSize({ base: 'no-such-ref', head: 'HEAD' }, repo, env)).toThrow(/git merge-base no-such-ref HEAD failed/);
  });
});
