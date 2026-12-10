import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GenomeNexusClient, callDeadline, path } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { fixtureName, replayFetch, takeMisses } from './support/replay.js';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('replayFetch', () => {
  it('names fixtures by host, a readable slug and a hash of method, URL and body', () => {
    const a = fixtureName('GET', 'https://www.genomenexus.org/annotation/7%3Ag.1A%3ET?x=1', null);
    expect(a).toMatch(/^www\.genomenexus\.org[/\\]get-annotation-7-3ag-1a-3et-x-1-[0-9a-f]{12}\.json$/);
    expect(fixtureName('POST', 'https://h/annotation', '["a"]')).not.toBe(fixtureName('POST', 'https://h/annotation', '["b"]'));
  });

  it('fails, without touching the network, when a fixture is missing', async () => {
    const dir = tempDir();
    const fetch = replayFetch(dir, false);
    await expect(fetch('https://www.genomenexus.org/version', { method: 'GET' })).rejects.toThrow(/npm run fixtures:record/);
    expect(takeMisses()).toEqual(['GET https://www.genomenexus.org/version']);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('records a missing fixture even when the client swallows the error as a network failure', async () => {
    const client = new GenomeNexusClient(loadConfig({}), { fetch: replayFetch(tempDir(), false), retryDelayMs: 0 });
    const e = await client.request('GRCh37', { path: path`/version` }, callDeadline(1000)).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(GnError);
    // setup.ts fails the test from this list; take it here so this test passes.
    expect(takeMisses()).toEqual(['GET https://www.genomenexus.org/version', 'GET https://www.genomenexus.org/version']);
  });

  it('blocks the real network, and fails a test whose client uses it', async () => {
    await expect(fetch('https://www.genomenexus.org/version')).rejects.toThrow(/may not reach the network/);
    const client = new GenomeNexusClient(loadConfig({}), { retryDelayMs: 0 });
    await client.request('GRCh37', { path: path`/version` }, callDeadline(1000)).catch(() => undefined);
    expect(takeMisses()).toEqual(Array(3).fill('GET https://www.genomenexus.org/version'));
  });

  it('replays what it recorded: status, Retry-After, content type and an empty body', async () => {
    const dir = tempDir();
    const live = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 429, headers: { 'retry-after': '7', 'x-other': 'dropped' } })),
    );
    const url = 'https://www.genomenexus.org/annotation';
    const init: RequestInit = { method: 'POST', body: '["7:g.140453136A>T"]' };
    const recorded = await replayFetch(dir, true, live)(url, init);
    expect(live).toHaveBeenCalledTimes(1);
    const file = JSON.parse(readFileSync(join(dir, fixtureName('POST', url, init.body as string)), 'utf8')) as unknown;
    expect(file).toEqual({
      request: { method: 'POST', url, body: '["7:g.140453136A>T"]' },
      response: { status: 429, contentType: null, retryAfter: '7', body: '' },
    });
    for (const res of [recorded, await replayFetch(dir, false)(url, init)]) {
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('7');
      expect(res.headers.get('content-type')).toBeNull();
      expect(res.headers.get('x-other')).toBeNull();
      expect(await res.text()).toBe('');
    }
  });
});
