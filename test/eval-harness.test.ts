// The eval harness's scoring, stream parsing and report, without running Claude.
import { describe, expect, it } from 'vitest';
import {
  compareReports,
  extractAnswer,
  isCorrect,
  parseFlags,
  parseStream,
  scoreQuestion,
  selectQuestions,
  type Question,
  type QuestionResult,
  type RunReport,
} from '../evals/harness.js';

const QUESTIONS: Question[] = [
  { id: 'q01', question: 'A?', answer: 'p.V600E', tier: 'pr' },
  { id: 'q02', question: 'B?', answer: 'ENST1', tier: 'weekly' },
  { id: 'q03', question: 'C?', answer: 'yes', tier: 'pr' },
];

/** Events as `claude -p --output-format stream-json --verbose` writes them (shapes from a real run). */
const init = (tools = ['mcp__genome-nexus__annotate_variant'], status = 'connected') =>
  JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: [{ name: 'genome-nexus', status }] });
const toolUse = (name = 'mcp__genome-nexus__annotate_variant') =>
  JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'tool_use', name, input: {} }] } });
const toolResult = (isError?: boolean) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x', ...(isError === undefined ? {} : { is_error: isError }) }] } });
const result = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 2, total_cost_usd: 0.01, ...extra });

describe('selectQuestions', () => {
  it('filters by IDs and tier together', () => {
    expect(selectQuestions(QUESTIONS, {}).map((q) => q.id)).toEqual(['q01', 'q02', 'q03']);
    expect(selectQuestions(QUESTIONS, { tier: 'pr' }).map((q) => q.id)).toEqual(['q01', 'q03']);
    expect(selectQuestions(QUESTIONS, { ids: ['q01', 'q03'], tier: 'pr' }).map((q) => q.id)).toEqual(['q01', 'q03']);
  });

  it('refuses an unknown ID, or one the tier would drop, rather than running fewer questions', () => {
    expect(() => selectQuestions(QUESTIONS, { ids: ['q01', 'q99'] })).toThrow('Unknown question ID: q99');
    expect(() => selectQuestions(QUESTIONS, { ids: ['q01', 'q02'], tier: 'pr' })).toThrow('Not in the pr tier: q02');
  });
});

describe('parseFlags', () => {
  it('reads --name value pairs and refuses an unknown name, so a typo cannot widen a run', () => {
    expect([...parseFlags(['--ids', 'q01', '--tier', 'pr'], ['ids', 'tier'])]).toEqual([
      ['ids', 'q01'],
      ['tier', 'pr'],
    ]);
    expect(() => parseFlags(['--milestone', 'M2'], ['ids', 'tier'])).toThrow('Unknown flag --milestone');
    expect(() => parseFlags(['--ids'], ['ids'])).toThrow('Expected --name value pairs');
  });
});

describe('scoring (evals/README.md)', () => {
  it("takes the last ANSWER line's text, trimmed", () => {
    expect(extractAnswer('It is p.V600E.\n\nANSWER: p.V600E')).toBe('p.V600E');
    expect(extractAnswer('ANSWER: guess\nOn reflection:\n  ANSWER:   p.V600E  \n')).toBe('p.V600E');
    expect(extractAnswer('The answer: p.V600E')).toBeNull();
    expect(extractAnswer('ANSWER:')).toBeNull();
    expect(extractAnswer(null)).toBeNull();
  });

  it('ignores case and surrounding space, nothing else', () => {
    expect(isCorrect('P.v600e', 'p.V600E')).toBe(true);
    expect(isCorrect('p.V600E.', 'p.V600E')).toBe(false);
    expect(isCorrect('`p.V600E`', 'p.V600E')).toBe(false);
    expect(isCorrect(null, 'p.V600E')).toBe(false);
  });
});

describe('parseStream', () => {
  it('counts calls to the server, tool errors, turns and cost, and reads the final text', () => {
    const s = parseStream([init(), toolUse(), toolResult(), toolUse(), toolResult(true), 'not json', '', result('ANSWER: p.V600E')]);
    expect(s).toMatchObject({ toolCalls: 2, toolErrors: 1, turns: 2, costUsd: 0.01, finalText: 'ANSWER: p.V600E', serverConnected: true, failed: false });
    expect(s.models).toEqual(['claude-haiku-5-5']);
  });

  it('notes whether claude -p started a session', () => {
    expect(parseStream([init(), result('ANSWER: x')]).started).toBe(true);
    expect(parseStream(['Error: not logged in']).started).toBe(false);
  });

  it('marks a run with no result event, or an error result, as failed', () => {
    expect(parseStream([init(), toolUse()]).failed).toBe(true);
    expect(parseStream([init(), result('', { subtype: 'error_max_turns', is_error: true })]).failed).toBe(true);
  });
});

describe('scoreQuestion', () => {
  const q = QUESTIONS[0] as Question;

  it('passes a correct answer from a clean run', () => {
    const r = scoreQuestion(q, parseStream([init(), toolUse(), toolResult(), result('ANSWER: p.V600E')]), 1000);
    expect(r).toMatchObject({ id: 'q01', expected: 'p.V600E', got: 'p.V600E', passed: true, toolCalls: 1, error: null });
  });

  it('fails a correct answer given without calling the server', () => {
    const r = scoreQuestion(q, parseStream([init(), result('ANSWER: p.V600E')]), 1000);
    expect(r).toMatchObject({ passed: false, toolCalls: 0, error: null });
  });

  it('reports a run that never started a session', () => {
    expect(scoreQuestion(q, parseStream(['Error: not logged in']), 1000).error).toBe('claude -p did not start a session');
  });

  it('fails a correct answer when the server did not connect', () => {
    const r = scoreQuestion(q, parseStream([init([], 'failed'), result('ANSWER: p.V600E')]), 1000);
    expect(r).toMatchObject({ passed: false, error: 'the server did not connect' });
  });

  it("fails a run whose tool list it can't check, or that lacks the server's tools", () => {
    const noList = JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'genome-nexus', status: 'connected' }] });
    expect(scoreQuestion(q, parseStream([noList, toolUse(), result('ANSWER: p.V600E')]), 1000)).toMatchObject({
      passed: false,
      error: "claude -p did not list the eval agent's tools",
    });
    expect(scoreQuestion(q, parseStream([init([]), result('ANSWER: p.V600E')]), 1000).error).toBe("the eval agent had none of the server's tools");
  });

  it('fails a correct answer when the eval agent had other tools, such as web fetch', () => {
    const r = scoreQuestion(q, parseStream([init(['mcp__genome-nexus__annotate_variant', 'WebFetch']), result('ANSWER: p.V600E')]), 1000);
    expect(r).toMatchObject({ passed: false, error: "the eval agent had tools other than the server's: WebFetch" });
  });
});

describe('compareReports', () => {
  const row = (id: string, expected: string, passed: boolean, toolCalls = 1): QuestionResult => ({
    id,
    expected,
    got: passed ? expected : 'other',
    passed,
    toolCalls,
    toolErrors: passed ? 0 : 1,
    turns: 2,
    costUsd: 0.01,
    durationMs: 1000,
    models: ['claude-opus-5-5'],
    error: null,
  });
  const report = (label: string, results: QuestionResult[], model = 'opus', questionsSha256 = 'q'.padEnd(64, '0')): RunReport => ({
    label,
    model,
    servedModels: ['claude-opus-5-5'],
    startedAt: '2026-12-10T00:00:00Z',
    questionsSha256,
    promptsSha256: `${label}p`.padEnd(64, '0'),
    results,
  });

  // Both builds answer the head's questions, so the reports' expected answers agree; what changed
  // comes from main's question file.
  const mainQuestions: Question[] = [
    { id: 'q01', question: 'A?', answer: 'p.V600E', tier: 'pr' },
    { id: 'q10', question: 'B?', answer: 'GRCh37', tier: 'pr' },
    { id: 'q14', question: 'C?', answer: 'no', tier: 'pr' },
  ];
  const headQuestions: Question[] = [
    { id: 'q01', question: 'A?', answer: 'p.V600E', tier: 'pr' },
    { id: 'q10', question: 'B?', answer: 'GRCh38', tier: 'pr' },
    { id: 'q21', question: 'D?', answer: 'yes', tier: 'pr' },
  ];

  it('shows both builds, the model and hashes, and lists new, removed and changed questions from the question files', () => {
    const md = compareReports(
      report('main', [row('q01', 'p.V600E', true), row('q10', 'GRCh38', false), row('q21', 'yes', false, 0)]),
      report('head', [row('q01', 'p.V600E', true), row('q10', 'GRCh38', true, 3), row('q21', 'yes', true)]),
      { base: mainQuestions, head: headQuestions },
    );
    expect(md).toContain('| Passed | 1/3 | 3/3 |');
    expect(md).toContain('| Tool calls | 2 | 5 |');
    expect(md).toContain('| Model | opus (claude-opus-5-5) | opus (claude-opus-5-5) |');
    expect(md).toContain('| q10 | `GRCh38` | fail (got `other`), 1 calls, 1 errors | pass, 3 calls |');
    expect(md).toContain('New questions: q21.');
    expect(md).toContain('Removed questions: q14.');
    expect(md).toContain('Changed expected answers: q10: `GRCh37` → `GRCh38`.');
    expect(md).not.toContain('Warning');
  });

  it("says new and changed questions weren't checked without main's question file", () => {
    expect(compareReports(report('main', []), report('head', []))).toContain('New, removed and changed questions: not checked');
  });

  it('lists a question only one run answered, and warns when the runs answered different questions', () => {
    const md = compareReports(report('main', [row('q14', 'no', true)], 'opus', 'a'.padEnd(64, '0')), report('head', [row('q01', 'p.V600E', true)]));
    expect(md).toContain('| q01 | `p.V600E` | — | pass, 1 calls |');
    expect(md).toContain('| q14 | `no` | pass, 1 calls | — |');
    expect(md).toContain("Warning: the two runs answered different questions; run both with the head's question file.");
  });

  it("marks new and changed questions the head run didn't answer", () => {
    const md = compareReports(report('main', []), report('head', [row('q01', 'p.V600E', true)]), { base: mainQuestions, head: headQuestions });
    expect(md).toContain('New questions: q21 (not run).');
    expect(md).toContain('Changed expected answers: q10 (not run): `GRCh37` → `GRCh38`.');
  });

  it("shows a failing run's answer, escaped for the table, or that it had none", () => {
    const md = compareReports(
      report('main', [{ ...row('q01', 'p.V600E', false), got: 'a | `b`' }]),
      report('head', [{ ...row('q01', 'p.V600E', false), got: null }]),
    );
    expect(md).toContain("| q01 | `p.V600E` | fail (got `a \\| 'b'`), 1 calls, 1 errors | fail (no ANSWER line), 1 calls, 1 errors |");
  });

  it('marks a correct answer given without calling the server', () => {
    const md = compareReports(report('main', []), report('head', [{ ...row('q01', 'p.V600E', false, 0), got: 'p.V600E' }]));
    expect(md).toContain('| q01 | `p.V600E` | — | fail (answered without calling the server), 0 calls, 1 errors |');
  });

  it('warns when both runs have the same label', () => {
    expect(compareReports(report('run', []), report('run', []))).toContain('Warning: both runs are labelled "run"');
  });

  it('warns when the two runs used different models', () => {
    expect(compareReports(report('main', [], 'opus'), report('head', [], 'haiku'))).toContain('Warning: the two runs used different models (opus, haiku).');
  });
});
