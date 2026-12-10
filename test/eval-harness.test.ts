// The eval harness's scoring, stream parsing and report, without running Claude.
import { describe, expect, it } from 'vitest';
import {
  compareReports,
  extractAnswer,
  isCorrect,
  parseStream,
  scoreQuestion,
  selectQuestions,
  type Question,
  type QuestionResult,
  type RunReport,
} from '../evals/harness.js';

const QUESTIONS: Question[] = [
  { id: 'q01', question: 'A?', answer: 'p.V600E', tier: 'pr', milestone: 'M2' },
  { id: 'q02', question: 'B?', answer: 'ENST1', tier: 'weekly', milestone: 'M2' },
  { id: 'q03', question: 'C?', answer: 'yes', tier: 'pr', milestone: 'M3' },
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
  it('filters by IDs, tier and milestone together', () => {
    expect(selectQuestions(QUESTIONS, {}).map((q) => q.id)).toEqual(['q01', 'q02', 'q03']);
    expect(selectQuestions(QUESTIONS, { tier: 'pr' }).map((q) => q.id)).toEqual(['q01', 'q03']);
    expect(selectQuestions(QUESTIONS, { tier: 'pr', milestone: 'M2' }).map((q) => q.id)).toEqual(['q01']);
    expect(selectQuestions(QUESTIONS, { ids: ['q02', 'q03'], tier: 'pr' }).map((q) => q.id)).toEqual(['q03']);
  });

  it('refuses an unknown ID rather than running fewer questions', () => {
    expect(() => selectQuestions(QUESTIONS, { ids: ['q01', 'q99'] })).toThrow('Unknown question ID: q99');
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

  it('fails a correct answer when the server did not connect', () => {
    const r = scoreQuestion(q, parseStream([init([], 'failed'), result('ANSWER: p.V600E')]), 1000);
    expect(r).toMatchObject({ passed: false, error: 'the server did not connect' });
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
  const report = (label: string, results: QuestionResult[], model = 'opus'): RunReport => ({
    label,
    model,
    servedModels: ['claude-opus-5-5'],
    startedAt: '2026-12-10T00:00:00Z',
    questionsSha256: `${label}q`.padEnd(64, '0'),
    promptsSha256: `${label}p`.padEnd(64, '0'),
    results,
  });

  it('shows both builds, the model and hashes, and lists new questions and changed answers apart', () => {
    const md = compareReports(
      report('main', [row('q01', 'p.V600E', true), row('q10', 'GRCh37', false)]),
      report('head', [row('q01', 'p.V600E', true), row('q10', 'GRCh38', true, 3), row('q21', 'yes', true)]),
    );
    expect(md).toContain('| Passed | 1/2 | 3/3 |');
    expect(md).toContain('| Tool calls | 2 | 5 |');
    expect(md).toContain('| Tool errors | 1 | 0 |');
    expect(md).toContain('| Model | opus (claude-opus-5-5) | opus (claude-opus-5-5) |');
    expect(md).toContain('| Questions sha256 | `mainq0000000` | `headq0000000` |');
    expect(md).toContain('| q10 | `GRCh38` | fail, 1 calls, 1 errors | pass, 3 calls |');
    expect(md).toContain('| q21 | `yes` | — | pass, 1 calls |');
    expect(md).toContain('New questions: q21.');
    expect(md).toContain('Changed expected answers: q10 (`GRCh37` → `GRCh38`).');
    expect(md).not.toContain('Warning');
  });

  it('warns when the two runs used different models', () => {
    expect(compareReports(report('main', [], 'opus'), report('head', [], 'haiku'))).toContain('Warning: the two runs used different models (opus, haiku).');
  });
});
