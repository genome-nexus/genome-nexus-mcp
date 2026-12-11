#!/usr/bin/env node
// Stop hook (docs/process.md §5): runs `npm run check` when the files it checks changed
// since the last passing run. On failure it blocks finishing and feeds the output back. On the
// loop guard's second pass (`stop_hook_active`) it runs again but only warns, so it never blocks
// twice in a row and a failure that remains is still reported.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PASS_FILE = '.claude/.stop-check-pass';
const MAX_REASON = 4000;

/**
 * Every file but the check's own outputs: `npm run check` lints JS and TS outside the paths
 * `eslint.config.js` ignores, reads the package and tool config, and its consistency tests read
 * Markdown (`AGENTS.md`, `CLAUDE.md`, `.claude/**`, `docs/spec.md`) and the paths it names, so a
 * narrower list misses changes that break it. Checking too often costs a few seconds; missing a
 * change lets a failure through.
 */
export const CHECKED_PATHS = ['.', `:(exclude)${PASS_FILE}`, ':(exclude,glob)coverage/**'];

/**
 * What to hash for one listed path, starting with a type tag so no file's bytes can pass for a
 * marker: `f` and a file's bytes, `l` and a link's target, `d` for a deleted or unreadable path,
 * `x` for anything else.
 */
function contents(path) {
  try {
    // lstat, not exists: existsSync follows links, so a dangling link would read as deleted.
    const stat = lstatSync(path);
    if (stat.isFile()) return Buffer.concat([Buffer.from('f'), readFileSync(path)]);
    if (stat.isSymbolicLink()) return `l${readlinkSync(path)}`;
    // A nested repository or worktree is listed as a directory (`vendor/`); its files are its own.
    return 'x';
  } catch {
    // Deleted (or made unreadable) since git listed it.
    return 'd';
  }
}

/** Hash of the paths and contents of the tracked and untracked (not ignored) files in CHECKED_PATHS. */
export function fingerprint(root) {
  const out = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard', '--', ...CHECKED_PATHS], {
    cwd: root,
    encoding: 'utf8',
  });
  const hash = createHash('sha256');
  for (const file of out.split('\0').filter(Boolean).sort()) {
    hash.update(`${file}\0`);
    hash.update(contents(join(root, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * 'allow' to let Claude stop; 'block' to run the check and block on failure; 'warn' to run it and
 * only warn (loop guard). With no pass recorded (e.g. in a fresh clone) it runs: matching
 * HEAD proves nothing, since the agent may have committed during the turn.
 */
export function decide({ stopHookActive, current, lastPass }) {
  if (current === lastPass) return 'allow';
  return stopHookActive ? 'warn' : 'block';
}

export function tail(text, max = MAX_REASON) {
  return text.length <= max ? text : `…${text.slice(text.length - max)}`;
}

function readInput() {
  try {
    return JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function main() {
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (!existsSync(join(root, 'package.json'))) return;
  const input = readInput();
  const passPath = join(root, PASS_FILE);
  let current;
  try {
    current = fingerprint(root);
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    process.stdout.write(JSON.stringify({ systemMessage: `Stop hook skipped npm run check: ${why}` }));
    return;
  }
  const lastPass = existsSync(passPath) ? readFileSync(passPath, 'utf8').trim() : '';
  const action = decide({ stopHookActive: input.stop_hook_active === true, current, lastPass });
  if (action === 'allow') return;

  const run = spawnSync('npm', ['run', 'check'], { cwd: root, encoding: 'utf8' });
  if (run.status === 0) {
    writeFileSync(passPath, `${current}\n`);
    return;
  }
  const output = tail(`${run.stdout ?? ''}${run.stderr ?? run.error?.message ?? ''}`);
  const message = lastPass
    ? 'npm run check failed after changes to the repository'
    : 'npm run check failed (no passing check recorded yet)';
  process.stdout.write(
    JSON.stringify(
      action === 'block'
        ? { decision: 'block', reason: `${message}. Fix it before finishing:\n${output}` }
        : { systemMessage: `${message}, and still fails after one attempt to fix it:\n${output}` },
    ),
  );
}

/** True when this file is the entry point, also when started through a symlink. */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return real(argv1) === real(fileURLToPath(moduleUrl));
}

if (isEntryPoint(process.argv[1], import.meta.url)) main();
