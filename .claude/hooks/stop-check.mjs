#!/usr/bin/env node
// Stop hook (docs/process.md §5): runs `npm run check` when files under src/ or test/ changed
// since the last passing run. On failure it blocks finishing and feeds the output back. On the
// loop guard's second pass (`stop_hook_active`) it runs again but only warns, so it never blocks
// twice in a row and a failure that remains is still reported.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PASS_FILE = '.claude/.stop-check-pass';
const MAX_REASON = 4000;

/** Hash of the paths and contents of tracked and untracked files under src/ and test/. */
export function fingerprint(root) {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', 'src', 'test'], {
    cwd: root,
    encoding: 'utf8',
  });
  const hash = createHash('sha256');
  for (const file of out.split('\n').filter(Boolean).sort()) {
    hash.update(`${file}\0`);
    const path = join(root, file);
    hash.update(existsSync(path) ? readFileSync(path) : '<deleted>');
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * 'allow' to let Claude stop; 'record' to take the current state as passing without running
 * (first run in a session with src/ and test/ unchanged from HEAD); 'block' to run the check and
 * block on failure; 'warn' to run it and only warn (loop guard).
 */
export function decide({ stopHookActive, current, lastPass, cleanTree }) {
  if (current === lastPass) return 'allow';
  if (!lastPass && cleanTree) return 'record';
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

/** True when src/ and test/ match HEAD (no staged, unstaged or untracked changes). */
function isCleanTree(root) {
  const out = execFileSync('git', ['status', '--porcelain', '--', 'src', 'test'], { cwd: root, encoding: 'utf8' });
  return out.trim() === '';
}

function main() {
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (!existsSync(join(root, 'package.json'))) return;
  const input = readInput();
  const passPath = join(root, PASS_FILE);
  let current;
  let cleanTree;
  try {
    current = fingerprint(root);
    cleanTree = isCleanTree(root);
  } catch {
    return; // not a git checkout: nothing to compare against
  }
  const lastPass = existsSync(passPath) ? readFileSync(passPath, 'utf8').trim() : '';
  const action = decide({ stopHookActive: input.stop_hook_active === true, current, lastPass, cleanTree });
  if (action === 'allow') return;
  if (action === 'record') {
    writeFileSync(passPath, `${current}\n`);
    return;
  }

  const run = spawnSync('npm', ['run', 'check'], { cwd: root, encoding: 'utf8' });
  if (run.status === 0) {
    writeFileSync(passPath, `${current}\n`);
    return;
  }
  const output = tail(`${run.stdout ?? ''}${run.stderr ?? run.error?.message ?? ''}`);
  const message = `npm run check failed after changes under src/ or test/`;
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
