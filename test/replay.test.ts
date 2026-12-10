import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureName, replayFetch } from './support/replay.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('replayFetch', () => {
  it('names fixtures by host, a readable slug and a hash of method, URL and body', () => {
    const a = fixtureName('GET', 'https://www.genomenexus.org/annotation/7%3Ag.1A%3ET?x=1', null);
    expect(a).toMatch(/^www\.genomenexus\.org[/\\]get-annotation-7-3ag-1a-3et-x-1-[0-9a-f]{12}\.json$/);
    expect(fixtureName('POST', 'https://h/annotation', '["a"]')).not.toBe(fixtureName('POST', 'https://h/annotation', '["b"]'));
  });

  it('fails loudly, without touching the network, when a fixture is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-'));
    dirs.push(dir);
    const fetch = replayFetch(dir, false);
    await expect(fetch('https://www.genomenexus.org/version', { method: 'GET' })).rejects.toThrow(/npm run fixtures:record/);
    expect(readdirSync(dir)).toEqual([]);
  });
});
