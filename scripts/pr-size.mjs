// A branch's changed lines against its base, counted as AGENTS.md "Small PRs" counts them (#105):
// added plus deleted lines from `git diff --numstat <base>...<head>`, with fixtures, snapshots, eval
// data, generated code and lockfiles left out. Prints the total, the per-area breakdown PR
// descriptions use (src/, tests, docs, other) and the lines left out, per kind.
//
//   npm run pr:size [-- [--base <ref>] [--head <ref>]]    (defaults: origin/main and HEAD)
//
// Only committed changes count: the working tree and the index are not read.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const AREAS = ['src/', 'tests', 'docs', 'other'];
export const LEFT_OUT = ['fixtures', 'snapshots', 'eval data', 'generated code', 'lockfiles'];
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']);
const TEST_FILE = /\.test\.[cm]?[jt]s$/;

/**
 * Where a file's changed lines go: `counted` with an area of AREAS, or left out with a kind of
 * LEFT_OUT. Markdown outside src/ counts as docs, including under the recorded directories
 * (test/fixtures/README.md is written by hand).
 */
export function classify(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const markdown = name.endsWith('.md');
  if (path.startsWith('test/fixtures/') && !markdown) return { counted: false, group: 'fixtures' };
  if (path.startsWith('test/behavior/') && !markdown) return { counted: false, group: 'snapshots' };
  // evals/questions.json, and any eval report committed under evals/.
  if (path.startsWith('evals/') && name.endsWith('.json')) return { counted: false, group: 'eval data' };
  // Build and test output; both are gitignored, so they appear only if force-added.
  if (path.startsWith('dist/') || path.startsWith('coverage/')) return { counted: false, group: 'generated code' };
  if (LOCKFILES.has(name)) return { counted: false, group: 'lockfiles' };
  if (path.startsWith('src/')) return { counted: true, group: 'src/' };
  if (markdown || path.startsWith('docs/')) return { counted: true, group: 'docs' };
  if (path.startsWith('test/') || TEST_FILE.test(name)) return { counted: true, group: 'tests' };
  return { counted: true, group: 'other' };
}

/**
 * Parses `git diff --numstat -z` output. A record is `added\tdeleted\tpath\0`, or for a rename or
 * copy `added\tdeleted\t\0old\0new\0`; a binary file has `-` for both counts.
 */
export function parseNumstat(text) {
  const tokens = text.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (record === '') continue;
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    if (first < 0 || second < 0) throw new Error(`Unexpected numstat record: ${JSON.stringify(record)}`);
    const added = record.slice(0, first);
    const deleted = record.slice(first + 1, second);
    let path = record.slice(second + 1);
    let oldPath;
    if (path === '') {
      oldPath = tokens[++i];
      path = tokens[++i];
      if (!oldPath || !path) throw new Error(`Unexpected numstat rename record: ${JSON.stringify(record)}`);
    }
    const binary = added === '-' && deleted === '-';
    const entry = { path, added: binary ? 0 : Number(added), deleted: binary ? 0 : Number(deleted), binary };
    if (!binary && !(Number.isInteger(entry.added) && Number.isInteger(entry.deleted))) {
      throw new Error(`Unexpected numstat counts: ${JSON.stringify(record)}`);
    }
    if (oldPath !== undefined) entry.oldPath = oldPath;
    entries.push(entry);
  }
  return entries;
}

/** Sums entries per area and per kind left out. A renamed file goes by its new path. */
export function tally(entries) {
  const bucket = () => ({ lines: 0, files: 0 });
  const result = {
    counted: { lines: 0, added: 0, deleted: 0, files: 0 },
    areas: Object.fromEntries(AREAS.map((a) => [a, bucket()])),
    leftOut: { lines: 0, files: 0 },
    kinds: Object.fromEntries(LEFT_OUT.map((k) => [k, bucket()])),
    binary: [],
  };
  for (const entry of entries) {
    const { counted, group } = classify(entry.path);
    const lines = entry.added + entry.deleted;
    if (entry.binary) result.binary.push(entry.path);
    if (counted) {
      result.counted.lines += lines;
      result.counted.added += entry.added;
      result.counted.deleted += entry.deleted;
      result.counted.files += 1;
      result.areas[group].lines += lines;
      result.areas[group].files += 1;
    } else {
      result.leftOut.lines += lines;
      result.leftOut.files += 1;
      result.kinds[group].lines += lines;
      result.kinds[group].files += 1;
    }
  }
  return result;
}

const files = (n) => `${n} file${n === 1 ? '' : 's'}`;

/** The report: the counted total and areas, then what was left out. */
export function format(t, { base, head, mergeBase }) {
  const width = Math.max(...[t.counted.lines, t.leftOut.lines].map((n) => String(n).length));
  const row = (label, b) => `    ${label.padEnd(14)} ${String(b.lines).padStart(width)}  (${files(b.files)})`;
  const lines = [
    `Changed lines, ${base}...${head} (merge base ${mergeBase}), as AGENTS.md "Small PRs" counts them:`,
    `  counted:  ${t.counted.lines}  (+${t.counted.added} -${t.counted.deleted}, ${files(t.counted.files)})`,
    ...AREAS.map((a) => row(a, t.areas[a])),
    `  left out: ${t.leftOut.lines}  (${files(t.leftOut.files)})`,
    ...LEFT_OUT.map((k) => row(k, t.kinds[k])),
  ];
  if (t.binary.length > 0) lines.push(`  binary files, no line count: ${t.binary.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

/** Reads `--base <ref>` / `--base=<ref>` and the same for `--head`. Returns { error } on a bad argument. */
export function parseArgs(argv) {
  const options = { base: 'origin/main', head: 'HEAD' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    const match = /^--(base|head)(?:=(.*))?$/.exec(arg);
    if (!match) return { error: `unknown argument: ${arg}` };
    const value = match[2] ?? argv[++i];
    if (!value || value.startsWith('-')) return { error: `--${match[1]} needs a ref` };
    options[match[1]] = value;
  }
  return options;
}

function git(args, cwd, env) {
  const run = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(run.stderr || run.error?.message || '').trim()}`);
  return run.stdout;
}

/** The report for base...head in the repository at cwd, with git run in env. */
export function prSize({ base, head }, cwd = process.cwd(), env = process.env) {
  const mergeBase = git(['merge-base', base, head], cwd, env).trim().slice(0, 7);
  // -M: count a renamed file's changed lines, not its whole content, whatever diff.renames says.
  const numstat = git(['diff', '--numstat', '-z', '-M', '--no-color', `${base}...${head}`, '--'], cwd, env);
  return format(tally(parseNumstat(numstat)), { base, head, mergeBase });
}

const USAGE = 'Usage: npm run pr:size [-- [--base <ref>] [--head <ref>]]  (defaults: origin/main and HEAD)';

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.error) {
    console.error(`${options.error}\n${USAGE}`);
    process.exit(2);
  }
  try {
    process.stdout.write(prSize(options));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
