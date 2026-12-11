#!/usr/bin/env node
// docs/process.md §5, "No silent skips": fails when the Vitest JSON report lists any skipped or todo test.
// Lint bans .skip/.only/.todo; this also catches skips decided at run time (skipIf, ctx.skip()).
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: no-skipped-tests.mjs <vitest-json-report>');
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, 'utf8'));
const skipped = (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);
if (skipped > 0) {
  console.error(`${skipped} test(s) skipped or todo; skipped tests are not allowed (docs/process.md §5).`);
  process.exit(1);
}
