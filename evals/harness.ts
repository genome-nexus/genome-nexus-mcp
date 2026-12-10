// Eval harness (docs/process.md §8, evals/README.md). Each question runs through headless Claude Code
// (`claude -p`) with only this server configured, from an empty directory, with project settings and
// built-in tools off, so the eval agent can answer only through the server and sees none of this
// repository's instructions. Node 22.18 or later runs this file directly:
//
//   node evals/harness.ts run --server <dist/index.js> --model <model> --out <report.json>
//        [--label <name>] [--ids q01,q10] [--tier pr|weekly] [--concurrency 2] [--questions <file>]
//   node evals/harness.ts compare <base.json> <head.json> [--base-questions <main's questions.json>]
//        (Markdown report on stdout)
//
// Both builds answer the same questions: the head's (the default --questions). compare reads main's
// question file to list new, changed and removed questions (docs/process.md §8).
//
// Plain TypeScript with no relative imports, so Node can strip the types and run it as it is.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface Question {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  readonly tier: 'pr' | 'weekly';
}

export interface Selection {
  readonly ids?: readonly string[] | undefined;
  readonly tier?: string | undefined;
}

export interface StreamSummary {
  /** Calls to this server's tools. */
  readonly toolCalls: number;
  /** Tool results marked as errors (`isError`), which often point to an unclear description. */
  readonly toolErrors: number;
  readonly finalText: string | null;
  readonly turns: number | null;
  readonly costUsd: number | null;
  readonly models: readonly string[];
  /** Tools the eval agent had, from the init event: only this server's, or the run is invalid. */
  readonly tools: readonly string[];
  readonly serverConnected: boolean;
  /** Whether the init event listed the agent's tools; without the list, isolation can't be checked. */
  readonly toolsReported: boolean;
  /** Whether claude -p started a session (its init event). */
  readonly started: boolean;
  readonly failed: boolean;
}

export interface QuestionResult {
  readonly id: string;
  readonly expected: string;
  readonly got: string | null;
  readonly passed: boolean;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly turns: number | null;
  readonly costUsd: number | null;
  readonly durationMs: number;
  /** Models that served the run, as the stream reports them. */
  readonly models: readonly string[];
  /** Why the run itself failed (not a wrong answer), or null. */
  readonly error: string | null;
}

export interface RunReport {
  readonly label: string;
  readonly model: string;
  readonly servedModels: readonly string[];
  readonly startedAt: string;
  /** Hash of the questions run (id, question, answer), so two reports can be checked for the same set. */
  readonly questionsSha256: string;
  /** Hash of the server instructions and the tools/list result: what the eval agent was shown. */
  readonly promptsSha256: string;
  readonly results: readonly QuestionResult[];
}

const SERVER_NAME = 'genome-nexus';
const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const ANSWER_FORMAT = 'Use the genome-nexus tools to find the answer. End your reply with one line: ANSWER: <answer>';
const QUESTION_TIMEOUT_MS = 300_000;
// Settings the server needs to reach upstream from this environment, passed on when set.
const SERVER_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS'];

export function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function selectQuestions(all: readonly Question[], selection: Selection): Question[] {
  const unknown = (selection.ids ?? []).filter((id) => !all.some((q) => q.id === id));
  if (unknown.length > 0) throw new Error(`Unknown question ID: ${unknown.join(', ')}`);
  const otherTier = all.filter((q) => selection.ids?.includes(q.id) === true && selection.tier !== undefined && q.tier !== selection.tier);
  if (otherTier.length > 0) throw new Error(`Not in the ${selection.tier ?? ''} tier: ${otherTier.map((q) => q.id).join(', ')}`);
  return all.filter(
    (q) =>
      (selection.ids === undefined || selection.ids.includes(q.id)) &&
      (selection.tier === undefined || q.tier === selection.tier),
  );
}

/** The text of the reply's last `ANSWER:` line, trimmed, or null (evals/README.md "Scoring"). */
export function extractAnswer(text: string | null): string | null {
  if (text === null) return null;
  const lines = [...text.matchAll(/^[ \t]*ANSWER:[ \t]*(.*?)[ \t]*$/gm)];
  const last = lines.at(-1)?.[1];
  return last === undefined || last === '' ? null : last;
}

export function isCorrect(got: string | null, expected: string): boolean {
  return got !== null && got.trim().toLowerCase() === expected.trim().toLowerCase();
}

type Json = Record<string, unknown>;
const asRecord = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Summarizes `claude -p --output-format stream-json --verbose` output, one JSON event per line. */
export function parseStream(lines: readonly string[]): StreamSummary {
  let toolCalls = 0;
  let toolErrors = 0;
  let finalText: string | null = null;
  let turns: number | null = null;
  let costUsd: number | null = null;
  let tools: string[] = [];
  let toolsReported = false;
  let serverConnected = false;
  let started = false;
  let failed = true;
  const models = new Set<string>();
  for (const line of lines) {
    if (line.trim() === '') continue;
    let event: Json;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      started = true;
      toolsReported = Array.isArray(event['tools']);
      tools = asArray(event['tools']).filter((t): t is string => typeof t === 'string');
      serverConnected = asArray(event['mcp_servers']).some((s) => asRecord(s)['name'] === SERVER_NAME && asRecord(s)['status'] === 'connected');
    } else if (event['type'] === 'assistant' || event['type'] === 'user') {
      const message = asRecord(event['message']);
      if (typeof message['model'] === 'string') models.add(message['model']);
      for (const block of asArray(message['content']).map(asRecord)) {
        if (block['type'] === 'tool_use' && typeof block['name'] === 'string' && block['name'].startsWith(TOOL_PREFIX)) toolCalls += 1;
        if (block['type'] === 'tool_result' && block['is_error'] === true) toolErrors += 1;
      }
    } else if (event['type'] === 'result') {
      finalText = typeof event['result'] === 'string' ? event['result'] : null;
      turns = typeof event['num_turns'] === 'number' ? event['num_turns'] : null;
      costUsd = typeof event['total_cost_usd'] === 'number' ? event['total_cost_usd'] : null;
      failed = event['is_error'] === true || event['subtype'] !== 'success';
    }
  }
  return { toolCalls, toolErrors, finalText, turns, costUsd, models: [...models], tools, toolsReported, serverConnected, started, failed };
}

const NOT_STARTED = 'claude -p did not start a session';
const RUN_ENDED_WITH_ERROR = 'claude -p ended with an error';

/** Why a parsed run can't be scored, or null when it can. */
export function runProblem(s: StreamSummary): string | null {
  if (!s.started) return NOT_STARTED;
  if (!s.serverConnected) return 'the server did not connect';
  if (!s.toolsReported) return "claude -p did not list the eval agent's tools";
  const others = s.tools.filter((t) => !t.startsWith(TOOL_PREFIX));
  if (others.length > 0) return `the eval agent had tools other than the server's: ${others.join(', ')}`;
  if (s.tools.length === 0) return "the eval agent had none of the server's tools";
  if (s.failed) return RUN_ENDED_WITH_ERROR;
  return null;
}

export function scoreQuestion(q: Question, s: StreamSummary, durationMs: number): QuestionResult {
  const error = runProblem(s);
  const got = extractAnswer(s.finalText);
  return {
    id: q.id,
    expected: q.answer,
    got,
    // An answer given without asking the server (e.g. from memory) doesn't measure the server.
    passed: error === null && s.toolCalls > 0 && isCorrect(got, q.answer),
    toolCalls: s.toolCalls,
    toolErrors: s.toolErrors,
    turns: s.turns,
    costUsd: s.costUsd,
    durationMs,
    models: s.models,
    error,
  };
}

const passRate = (results: readonly QuestionResult[]) =>
  results.length === 0 ? 'n/a' : `${results.filter((r) => r.passed).length}/${results.length}`;
const sum = (results: readonly QuestionResult[], key: 'toolCalls' | 'toolErrors') => results.reduce((n, r) => n + r[key], 0);
const escapeCell = (text: string) => text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
function why(r: QuestionResult): string {
  if (r.error !== null) return ` (${escapeCell(r.error)})`;
  if (r.passed) return '';
  if (r.toolCalls === 0 && isCorrect(r.got, r.expected)) return ' (answered without calling the server)';
  return r.got === null ? ' (no ANSWER line)' : ` (got \`${escapeCell(r.got).replace(/`/g, "'")}\`)`;
}
const cell = (r: QuestionResult | undefined) =>
  r === undefined ? '—' : `${r.passed ? 'pass' : 'fail'}${why(r)}, ${r.toolCalls} calls${r.toolErrors > 0 ? `, ${r.toolErrors} errors` : ''}`;

/**
 * The PR's eval report (docs/process.md §8): both builds on the head's questions, with the model and
 * hashes. With main's and the head's question files, it also lists questions that are new, removed,
 * or have a changed expected answer, judged against main's file.
 */
export function compareReports(
  base: RunReport,
  head: RunReport,
  questions: { readonly base: readonly Question[]; readonly head: readonly Question[] } | null = null,
): string {
  const baseById = new Map(base.results.map((r) => [r.id, r]));
  const headIds = new Set(head.results.map((r) => r.id));
  const rows = [...head.results.map((r) => r.id), ...base.results.map((r) => r.id).filter((id) => !headIds.has(id))];
  const headById = new Map(head.results.map((r) => [r.id, r]));
  const lines = [
    `| | ${base.label} | ${head.label} |`,
    '|---|---|---|',
    `| Passed | ${passRate(base.results)} | ${passRate(head.results)} |`,
    `| Tool calls | ${sum(base.results, 'toolCalls')} | ${sum(head.results, 'toolCalls')} |`,
    `| Tool errors | ${sum(base.results, 'toolErrors')} | ${sum(head.results, 'toolErrors')} |`,
    `| Model | ${base.model} (${base.servedModels.join(', ') || 'unknown'}) | ${head.model} (${head.servedModels.join(', ') || 'unknown'}) |`,
    `| Questions sha256 | \`${base.questionsSha256.slice(0, 12)}\` | \`${head.questionsSha256.slice(0, 12)}\` |`,
    `| Instructions and tools sha256 | \`${base.promptsSha256.slice(0, 12)}\` | \`${head.promptsSha256.slice(0, 12)}\` |`,
    '',
    `| Question | Expected | ${base.label} | ${head.label} |`,
    '|---|---|---|---|',
    ...rows.map((id) => {
      const r = headById.get(id) ?? baseById.get(id);
      return `| ${id} | \`${r?.expected ?? ''}\` | ${cell(baseById.get(id))} | ${cell(headById.get(id))} |`;
    }),
    '',
    ...questionChanges(questions, headIds),
  ];
  if (base.label === head.label) lines.push('', `Warning: both runs are labelled "${head.label}"; give each run its own --label.`);
  if (base.model !== head.model) lines.push('', `Warning: the two runs used different models (${base.model}, ${head.model}).`);
  if (base.questionsSha256 !== head.questionsSha256) {
    lines.push('', 'Warning: the two runs answered different questions; run both with the head\'s question file.');
  }
  return `${lines.join('\n')}\n`;
}

/** New, removed and changed questions between the two files; IDs the head run didn't answer are marked. */
function questionChanges(
  questions: { readonly base: readonly Question[]; readonly head: readonly Question[] } | null,
  ran: ReadonlySet<string>,
): string[] {
  if (questions === null) return ["New, removed and changed questions: not checked (give compare main's questions.json with --base-questions)."];
  const base = new Map(questions.base.map((q) => [q.id, q]));
  const headIds = new Set(questions.head.map((q) => q.id));
  const mark = (id: string) => (ran.has(id) ? id : `${id} (not run)`);
  const list = (items: readonly string[]) => (items.length === 0 ? 'none' : items.join(', '));
  return [
    `New questions: ${list(questions.head.filter((q) => !base.has(q.id)).map((q) => mark(q.id)))}.`,
    `Removed questions: ${list(questions.base.filter((q) => !headIds.has(q.id)).map((q) => q.id))}.`,
    `Changed expected answers: ${list(
      questions.head.flatMap((q) => {
        const b = base.get(q.id);
        return b !== undefined && b.answer !== q.answer ? [`${mark(q.id)}: \`${b.answer}\` → \`${q.answer}\``] : [];
      }),
    )}.`,
  ];
}

/** Hash of what the eval agent is shown: the server instructions and the tools/list result. */
async function promptsHash(server: string, env: Record<string, string>): Promise<string> {
  const client = new Client({ name: 'eval-harness', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: 'ignore' }));
  try {
    return sha256({ instructions: client.getInstructions() ?? null, tools: (await client.listTools()).tools });
  } finally {
    await client.close();
  }
}

function serverEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of Object.keys(process.env)) {
    const value = process.env[name];
    if (value !== undefined && (SERVER_ENV.includes(name) || name.startsWith('GENOME_NEXUS_'))) env[name] = value;
  }
  return env;
}

/** One question, from a fresh empty directory that is removed afterwards. */
function askOne(q: Question, server: string, model: string, env: Record<string, string>): Promise<QuestionResult> {
  const dir = mkdtempSync(join(tmpdir(), 'gn-eval-'));
  // The agent works in an empty folder; its MCP config sits beside it, not in it.
  const work = join(dir, 'work');
  mkdirSync(work);
  const config = join(dir, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [server], env } } }));
  const args = [
    '-p', `${q.question}\n\n${ANSWER_FORMAT}`,
    '--model', model,
    '--setting-sources', 'user',
    '--strict-mcp-config', '--mcp-config', config,
    '--tools', '',
    '--allowedTools', `mcp__${SERVER_NAME}`,
    '--no-session-persistence',
    '--output-format', 'stream-json', '--verbose',
  ];
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn('claude', args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: QUESTION_TIMEOUT_MS });
    // If claude ignores the timeout's SIGTERM, stop it for good.
    const kill = setTimeout(() => child.kill('SIGKILL'), QUESTION_TIMEOUT_MS + 10_000);
    let out = '';
    let err = '';
    let finished = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    // Only the tail, to say why claude stopped (e.g. not logged in).
    child.stderr.on('data', (d: string) => (err = (err + d).slice(-200)));
    const finish = (problem: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(kill);
      rmSync(dir, { recursive: true, force: true });
      const result = scoreQuestion(q, parseStream(out.split('\n')), Date.now() - started);
      // A specific setup problem from the stream beats the exit; the exit (e.g. a timeout) beats a generic one.
      const generic = result.error === null || result.error === RUN_ENDED_WITH_ERROR || result.error === NOT_STARTED;
      done(problem === null || !generic ? result : { ...result, passed: false, error: problem });
    };
    child.on('error', (err) => finish(`could not run claude: ${err.message}`));
    child.on('close', (code, signal) => {
      const timedOut = signal !== null && Date.now() - started >= QUESTION_TIMEOUT_MS - 1000;
      finish(timedOut ? `timed out after ${QUESTION_TIMEOUT_MS / 1000} s` : signal !== null ? `stopped by ${signal}` : code === 0 ? null : `claude exited with ${code}${err.trim() === '' ? '' : `: ${err.trim().replace(/\s+/g, ' ')}`}`);
    });
  });
}

async function run(flags: Map<string, string>): Promise<void> {
  const need = (name: string) => {
    const v = flags.get(name);
    if (v === undefined) throw new Error(`--${name} is required`);
    return v;
  };
  const server = resolve(need('server'));
  const model = need('model');
  const out = need('out');
  const all = readQuestions(flags.get('questions') ?? OWN_QUESTIONS);
  const questions = selectQuestions(all, { ids: flags.get('ids')?.split(','), tier: flags.get('tier') });
  if (questions.length === 0) throw new Error('No questions selected');
  const env = serverEnv();
  const startedAt = new Date().toISOString();
  const prompts = await promptsHash(server, env);
  const concurrency = Number(flags.get('concurrency') ?? '2');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a whole number of at least 1');
  const results: QuestionResult[] = new Array<QuestionResult>(questions.length);
  let next = 0;
  const worker = async () => {
    while (next < questions.length) {
      const i = next++;
      const q = questions[i] as Question;
      results[i] = await askOne(q, server, model, env);
      process.stderr.write(`${q.id}: ${results[i].passed ? 'pass' : 'fail'}${results[i].error ? ` (${results[i].error})` : ''}\n`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const servedModels = [...new Set(results.flatMap((r) => r.models))];
  const report: RunReport = {
    label: flags.get('label') ?? 'run',
    model,
    servedModels,
    startedAt,
    questionsSha256: sha256(questions.map(({ id, question, answer }) => ({ id, question, answer }))),
    promptsSha256: prompts,
    results,
  };
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`${report.label}: ${passRate(results)} passed; report in ${out}\n`);
  const invalid = results.filter((r) => r.error !== null).length;
  if (invalid > 0) {
    process.stderr.write(`${invalid} of ${results.length} runs are invalid (see their errors); fix the setup and run again.\n`);
    process.exitCode = 1;
  }
}

const OWN_QUESTIONS = fileURLToPath(new URL('./questions.json', import.meta.url));
const RUN_FLAGS = ['server', 'model', 'out', 'label', 'ids', 'tier', 'concurrency', 'questions'];

function readQuestions(file: string): Question[] {
  return JSON.parse(readFileSync(file, 'utf8')) as Question[];
}

/** `--name value` pairs; an unknown name is an error, so a typo can't widen a run. */
export function parseFlags(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (name === undefined || !name.startsWith('--') || value === undefined) throw new Error(`Expected --name value pairs, got ${args.join(' ')}`);
    if (!allowed.includes(name.slice(2))) throw new Error(`Unknown flag ${name}; expected one of ${allowed.map((f) => `--${f}`).join(', ')}`);
    flags.set(name.slice(2), value);
  }
  return flags;
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === 'run') return run(parseFlags(rest, RUN_FLAGS));
  const [baseFile, headFile, ...more] = rest;
  if (command === 'compare' && baseFile !== undefined && headFile !== undefined) {
    const flags = parseFlags(more, ['base-questions']);
    const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as RunReport;
    const baseQuestions = flags.get('base-questions');
    const questions = baseQuestions === undefined ? null : { base: readQuestions(baseQuestions), head: readQuestions(OWN_QUESTIONS) };
    process.stdout.write(compareReports(read(baseFile), read(headFile), questions));
    return;
  }
  throw new Error(
    'Usage: node evals/harness.ts run --server <path> --model <model> --out <file> [...] | compare <base.json> <head.json> [--base-questions <file>]',
  );
}

// realpath: import.meta.url is the resolved path, so a symlinked checkout would otherwise do nothing.
if (process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
