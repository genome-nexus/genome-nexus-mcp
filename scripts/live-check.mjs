// Weekly live check (docs/process.md §5, plan T4.5), run by .github/workflows/weekly.yml with no
// model and no Anthropic key:
// 1. Each endpoint spec I7 reads as "unknown identifier" still answers a known ID with HTTP 200 and
//    a body, on both builds, so a removed route (an empty 404 upstream) isn't read as "not found".
// 2. `npm run fixtures:record` re-records every fixture through the real client against the live API;
//    its test files assert on what the tools' upstream requests return.
// 3. `npm run snapshots:update` rewrites the behaviour snapshots (fixed tool calls, as clients see
//    them) from the new fixtures, and `npm test` runs every unit test on them.
// Drift is a failing route, test or step, or a changed snapshot. The report goes to --out (markdown);
// the exit code is 1 on drift, 0 otherwise.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export const BUILDS = {
  GRCh37: process.env.GENOME_NEXUS_BASE_URL_GRCH37 ?? 'https://www.genomenexus.org',
  GRCh38: process.env.GENOME_NEXUS_BASE_URL_GRCH38 ?? 'https://grch38.genomenexus.org',
};

/** The endpoints I7 lists, each with an ID known on both builds. */
export const I7_ROUTES = [
  '/ensembl/canonical-gene/hgnc/BRAF',
  '/ensembl/canonical-gene/entrez/673',
  '/ensembl/canonical-transcript/hgnc/BRAF',
  '/ensembl/transcript/ENST00000288602',
];

/** Issue bodies are capped at 65,536 characters; the full report and diff go in the run's artifact. */
export const DIFF_LIMIT = 40_000;
/** Failures listed per step; the rest are counted. */
export const FAILURE_LIMIT = 30;
/** The whole report, below GitHub's 65,536 with room for the workflow's footer. */
export const REPORT_LIMIT = 60_000;

/** A problem with one route's answer to a known ID, or null when it answered HTTP 200 with JSON. */
export function routeProblem(status, body) {
  if (status !== 200) return `HTTP ${status}${body.trim() === '' ? ' with an empty body' : ''}`;
  if (body.trim() === '') return 'HTTP 200 with an empty body';
  try {
    JSON.parse(body);
    return null;
  } catch {
    return 'HTTP 200 with a body that is not JSON';
  }
}

/** Every I7 route on every build: a list of { build, url, problem } for those that failed. */
export async function checkRoutes(fetchFn = fetch, builds = BUILDS, routes = I7_ROUTES) {
  const failed = [];
  for (const [build, base] of Object.entries(builds)) {
    for (const route of routes) {
      const url = `${base}${route}`;
      let problem;
      try {
        const res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
        problem = routeProblem(res.status, await res.text());
      } catch (err) {
        problem = `request failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (problem !== null) failed.push({ build, url, problem });
    }
  }
  return failed;
}

/** Failed tests in a vitest JSON report: "file > test: first line of the failure". */
export function failedTests(report, root = ROOT) {
  const out = [];
  for (const file of report?.testResults ?? []) {
    const name = file.name?.startsWith(root) ? file.name.slice(root.length) : file.name;
    const failing = (file.assertionResults ?? []).filter((t) => t.status === 'failed');
    for (const t of failing) out.push(`${name} > ${t.fullName}: ${firstLine(t.failureMessages?.[0])}`);
    // A file that failed to load, or failed in a hook, has no failing test of its own.
    if (failing.length === 0 && file.status === 'failed') out.push(`${name}: ${firstLine(file.message)}`);
  }
  return out;
}

function firstLine(text) {
  const line = (text ?? '').split(/\r\n|\r|\n/).find((l) => l.trim() !== '') ?? '(no message)';
  return line.trim().slice(0, 300);
}

/** The diff, cut at the last whole line before `limit` characters, with a note when cut. */
export function truncate(diff, limit = DIFF_LIMIT) {
  if (diff.length <= limit) return diff;
  const cut = diff.lastIndexOf('\n', limit);
  return `${diff.slice(0, cut > 0 ? cut : limit)}\n… (cut at ${limit} characters; the full diff is in the run's artifact)`;
}

/** A code fence longer than any run of backticks in `text`, so upstream text can't close it. */
export function fence(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Upstream text as inline code, so it renders as written: no mention, link, reference or HTML comment. */
export function code(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks} ${text.replace(/[\r\n]+/g, ' ')} ${ticks}`;
}

/**
 * The markdown report. `steps` is a list of { name, ok, failures }. `text` lists every failure, for the run's
 * artifact; `issue` lists at most FAILURE_LIMIT per step and shortens the diff until it fits REPORT_LIMIT.
 */
export function report({ date, runUrl, routes, steps, diffStat, diff }) {
  const drift = routes.length > 0 || steps.some((s) => !s.ok) || diff.trim() !== '';
  const render = (failureLimit, diffLimit) => {
    const lines = [`Weekly live check of ${date}: ${drift ? 'drift found' : 'no drift'}.`];
    if (runUrl) lines.push('', `Run: ${runUrl}`);
    lines.push('', '### I7 routes, known IDs', '');
    if (routes.length === 0) lines.push('Every route answered HTTP 200 with JSON on both builds.');
    for (const r of routes) lines.push(`- ${r.build}: \`${r.url}\`: ${code(r.problem)}`);
    lines.push('', '### Tests and steps on live data', '');
    for (const s of steps) {
      lines.push(`- \`${s.name}\`: ${s.ok ? 'passed' : 'failed'}`);
      for (const f of s.failures.slice(0, failureLimit)) lines.push(`  - ${code(f)}`);
      if (s.failures.length > failureLimit) lines.push(`  - … and ${s.failures.length - failureLimit} more; see the report in the run's artifact`);
    }
    lines.push('', '### Behaviour snapshots', '');
    if (diff.trim() === '') {
      lines.push('No snapshot changed.');
    } else {
      const shown = truncate(diff, diffLimit).trimEnd();
      const [stat, block] = [fence(diffStat), fence(shown)];
      lines.push('Changed snapshots:', '', stat, diffStat.trimEnd(), stat, '', '<details><summary>Diff</summary>', '', `${block}diff`, shown, block, '', '</details>');
    }
    return `${lines.join('\n')}\n`;
  };
  let diffLimit = DIFF_LIMIT;
  let issue = render(FAILURE_LIMIT, diffLimit);
  while (issue.length > REPORT_LIMIT && diffLimit > 0) {
    diffLimit = Math.max(0, diffLimit - (issue.length - REPORT_LIMIT) - 1_000);
    issue = render(FAILURE_LIMIT, diffLimit);
  }
  return { drift, text: render(Infinity, Infinity), issue };
}

function run(command, args, env = {}) {
  console.error(`\n$ ${[command, ...args].join(' ')}`);
  const res = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
  return res.status === 0;
}

function capture(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
}

function readReport(file) {
  try {
    return JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
  } catch {
    return null;
  }
}

/** One npm script with a vitest JSON report, as a step for `report`. */
function vitestStep(name, args, file, env) {
  const ok = run('npm', ['run', name, ...args], env);
  const failures = existsSync(join(ROOT, file)) ? failedTests(readReport(file)) : [];
  if (!ok && failures.length === 0) failures.push('the step failed before any test failed; see the run log');
  return { name: `npm run ${name}`, ok, failures };
}

async function main() {
  const out = process.argv[process.argv.indexOf('--out') + 1];
  if (!process.argv.includes('--out') || !out) {
    console.error('Usage: node scripts/live-check.mjs --out <report.md>  (writes <report.md>.issue.md, cut to fit an issue, and <report.md>.diff too; exit 1 on drift)');
    process.exit(2);
  }
  const routes = await checkRoutes();
  const json = (file) => ['--', '--reporter=default', '--reporter=json', `--outputFile=${file}`];
  const steps = [
    vitestStep('fixtures:record', json('coverage/live-record.json'), 'coverage/live-record.json'),
    vitestStep('snapshots:update', json('coverage/live-snapshots.json'), 'coverage/live-snapshots.json'),
    // `npm test` writes coverage/vitest.json itself.
    vitestStep('test', [], 'coverage/vitest.json'),
  ];
  const diff = capture(['diff', '--no-color', '--', 'test/behavior']);
  const added = capture(['ls-files', '--others', '--exclude-standard', '--', 'test/behavior']);
  const diffStat = capture(['diff', '--stat', '--no-color', '--', 'test/behavior']) + added.split('\n').filter(Boolean).map((f) => ` ${f} (new)\n`).join('');
  const { drift, text, issue } = report({
    date: new Date().toISOString().slice(0, 10),
    runUrl: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
    routes,
    steps,
    diffStat,
    diff: diff + (added.trim() === '' ? '' : `\n(new snapshot files: ${added.trim().split('\n').join(', ')})\n`),
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  writeFileSync(`${out}.issue.md`, issue);
  writeFileSync(`${out}.diff`, diff);
  console.error(`\n${text}`);
  process.exit(drift ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
