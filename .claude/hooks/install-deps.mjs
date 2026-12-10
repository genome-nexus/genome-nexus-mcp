#!/usr/bin/env node
// SessionStart hook (docs/process.md §5): installs dependencies with `npm ci` when package-lock.json
// changed since the last install, or node_modules is missing. Prints one line either way.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const lock = join(root, 'package-lock.json');
const stamp = join(root, '.claude/.deps-installed');

if (existsSync(lock)) {
  const hash = createHash('sha256').update(readFileSync(lock)).digest('hex');
  const installed = existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : '';
  if (hash === installed && existsSync(join(root, 'node_modules'))) {
    console.log('genome-nexus-mcp: dependencies up to date');
  } else {
    const run = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8' });
    if (run.status === 0) {
      writeFileSync(stamp, `${hash}\n`);
      console.log('genome-nexus-mcp: dependencies installed (npm ci)');
    } else {
      console.log('genome-nexus-mcp: npm ci failed; run it by hand before `npm run check`');
    }
  }
}
