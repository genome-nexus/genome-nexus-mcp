#!/usr/bin/env node
// Stop hook (docs/process.md §5): runs `npm run check` when files under src/ or test/ changed
// since the last passing run. On failure it blocks finishing and feeds the output back.
// It respects the loop guard (`stop_hook_active`), so it never blocks twice in a row.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

/** 'allow' to let Claude stop, 'run' to run the check first. */
export function decide({ stopHookActive, current, lastPass }) {
  if (stopHookActive) return 'allow';
  if (current === lastPass) return 'allow';
  return 'run';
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
  const current = fingerprint(root);
  const lastPass = existsSync(passPath) ? readFileSync(passPath, 'utf8').trim() : '';
  if (decide({ stopHookActive: input.stop_hook_active === true, current, lastPass }) === 'allow') return;

  const run = spawnSync('npm', ['run', 'check'], { cwd: root, encoding: 'utf8' });
  if (run.status === 0) {
    writeFileSync(passPath, `${current}\n`);
    return;
  }
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason: `npm run check failed after changes under src/ or test/. Fix it before finishing:\n${tail(output)}`,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
