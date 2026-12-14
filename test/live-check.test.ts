// The weekly live check's own logic (scripts/live-check.mjs), on fake answers: no request leaves the
// machine. The live run itself is .github/workflows/weekly.yml.
import { describe, expect, it } from 'vitest';
import { checkRoutes, failedTests, I7_ROUTES, report, routeProblem, truncate } from '../scripts/live-check.mjs';

describe('routeProblem', () => {
  it('accepts HTTP 200 with JSON', () => {
    expect(routeProblem(200, '{"hugoSymbol":"BRAF"}')).toBeNull();
  });
  it('flags a removed route: an empty 404', () => {
    expect(routeProblem(404, '')).toBe('HTTP 404 with an empty body');
  });
  it('flags the empty 200 that I7 reads as an unknown transcript', () => {
    expect(routeProblem(200, '')).toBe('HTTP 200 with an empty body');
  });
  it('flags other statuses and non-JSON bodies', () => {
    expect(routeProblem(500, 'oops')).toBe('HTTP 500');
    expect(routeProblem(200, '<html></html>')).toBe('HTTP 200 with a body that is not JSON');
  });
});

describe('checkRoutes', () => {
  it('lists the I7 endpoints, each with an ID known on both builds', () => {
    expect(I7_ROUTES).toEqual([
      '/ensembl/canonical-gene/hgnc/BRAF',
      '/ensembl/canonical-gene/entrez/673',
      '/ensembl/canonical-transcript/hgnc/BRAF',
      '/ensembl/transcript/ENST00000288602',
    ]);
  });

  it('asks every route on every build and reports only failures, with their build and URL', async () => {
    const asked: string[] = [];
    const fake = (url: string) => {
      asked.push(url);
      if (url === 'https://b38/ensembl/canonical-gene/entrez/673') return Promise.resolve(new Response(null, { status: 404 }));
      if (url === 'https://b37/ensembl/transcript/ENST00000288602') return Promise.reject(new Error('socket hang up'));
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    const failed = await checkRoutes(fake, { GRCh37: 'https://b37', GRCh38: 'https://b38' });
    expect(asked).toHaveLength(8);
    expect(failed).toEqual([
      { build: 'GRCh37', url: 'https://b37/ensembl/transcript/ENST00000288602', problem: 'request failed: socket hang up' },
      { build: 'GRCh38', url: 'https://b38/ensembl/canonical-gene/entrez/673', problem: 'HTTP 404 with an empty body' },
    ]);
  });
});

describe('failedTests', () => {
  it('names failing tests and files that failed with no failing test', () => {
    const json = {
      testResults: [
        {
          name: '/repo/test/a.test.ts',
          status: 'failed',
          assertionResults: [
            { status: 'passed', fullName: 'ok' },
            { status: 'failed', fullName: 'braf > v600e', failureMessages: ['\nAssertionError: expected 1 to be 2\n    at x'] },
          ],
        },
        { name: '/repo/test/b.test.ts', status: 'failed', message: 'No fixture for: GET x', assertionResults: [] },
        { name: '/repo/test/c.test.ts', status: 'passed', assertionResults: [{ status: 'passed', fullName: 'fine' }] },
      ],
    };
    expect(failedTests(json, '/repo/')).toEqual([
      'test/a.test.ts > braf > v600e: AssertionError: expected 1 to be 2',
      'test/b.test.ts: No fixture for: GET x',
    ]);
  });
  it('reads a missing report as no failures', () => {
    expect(failedTests(null)).toEqual([]);
  });
});

describe('report', () => {
  const passed = [{ name: 'npm run fixtures:record', ok: true, failures: [] }];

  it('finds no drift when routes, steps and snapshots are all unchanged', () => {
    const { drift, text } = report({ date: '2026-12-14', runUrl: '', routes: [], steps: passed, diffStat: '', diff: '' });
    expect(drift).toBe(false);
    expect(text).toContain('no drift');
    expect(text).toContain('No snapshot changed.');
  });

  it('reads a failing route, a failing step or a changed snapshot each as drift', () => {
    const base = { date: '2026-12-14', runUrl: 'https://run', routes: [], steps: passed, diffStat: '', diff: '' };
    const route = report({ ...base, routes: [{ build: 'GRCh38', url: 'https://b38/x', problem: 'HTTP 404 with an empty body' }] });
    expect(route.drift).toBe(true);
    expect(route.text).toContain('- GRCh38: `https://b38/x`: HTTP 404 with an empty body');
    const step = report({ ...base, steps: [{ name: 'npm test', ok: false, failures: ['test/a.test.ts > t: boom'] }] });
    expect(step.drift).toBe(true);
    expect(step.text).toContain('- `npm test`: failed\n  - test/a.test.ts > t: boom');
    const snap = report({ ...base, diffStat: ' x.json | 2 +-\n', diff: '-a\n+b\n' });
    expect(snap.drift).toBe(true);
    expect(snap.text).toContain('Run: https://run');
    expect(snap.text).toContain('```diff\n-a\n+b\n```');
  });
});

describe('truncate', () => {
  it('keeps a short diff whole and cuts a long one at a line end, saying so', () => {
    expect(truncate('a\nb\n', 10)).toBe('a\nb\n');
    expect(truncate('aaaa\nbbbb\ncccc\n', 12)).toBe("aaaa\nbbbb\n… (cut at 12 characters; the full diff is in the run's artifact)");
  });
});
