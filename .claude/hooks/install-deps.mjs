#!/usr/bin/env node
// SessionStart hook (docs/process.md §5): installs dependencies with `npm ci` when package-lock.json
// changed since the last install, or node_modules is missing. Prints one line when there is a lockfile.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 'none' without a lockfile, 'current' when the last install used this lockfile, else 'install'. */
export function needsInstall({ lockHash, installedHash, hasNodeModules }) {
  if (!lockHash) return 'none';
  return lockHash === installedHash && hasNodeModules ? 'current' : 'install';
}

/** The last non-empty line of npm's output, capped, for a one-line failure message. */
export function lastLine(text, max = 200) {
  const line = text.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

function main() {
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const lock = join(root, 'package-lock.json');
  const stamp = join(root, '.claude/.deps-installed');
  const lockHash = existsSync(lock) ? createHash('sha256').update(readFileSync(lock)).digest('hex') : '';
  const installedHash = existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : '';
  const action = needsInstall({ lockHash, installedHash, hasNodeModules: existsSync(join(root, 'node_modules')) });
  if (action === 'none') return;
  if (action === 'current') {
    console.log('genome-nexus-mcp: dependencies up to date');
    return;
  }
  const run = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8' });
  if (run.status === 0) {
    writeFileSync(stamp, `${lockHash}\n`);
    console.log('genome-nexus-mcp: dependencies installed (npm ci)');
  } else {
    const why = lastLine(`${run.stderr ?? ''}${run.error?.message ?? ''}`);
    console.log(`genome-nexus-mcp: npm ci failed; run it by hand before \`npm run check\`${why ? ` (${why})` : ''}`);
  }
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
