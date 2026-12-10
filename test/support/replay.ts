// Record/replay for upstream responses (docs/plan.md T2.2). Tests replay committed fixtures;
// `npm run fixtures:record` re-records them through the real client against the live API.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FetchLike } from '../../src/client.js';

export const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/upstream', import.meta.url));

interface Fixture {
  readonly request: { readonly method: string; readonly url: string; readonly body: string | null };
  readonly response: {
    readonly status: number;
    readonly contentType: string | null;
    readonly retryAfter: string | null;
    readonly body: string;
  };
}

/** `<host>/<readable slug>-<hash>.json`; the hash covers method, URL and body. */
export function fixtureName(method: string, url: string, body: string | null): string {
  const u = new URL(url);
  const slug = `${method} ${u.pathname}${u.search}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  const hash = createHash('sha256').update(`${method} ${url}\n${body ?? ''}`).digest('hex').slice(0, 12);
  return join(u.host, `${slug}-${hash}.json`);
}

const misses: string[] = [];

/** The real fetch, taken before `setup.ts` blocks the global one, so only recording can use it. */
const liveFetch: FetchLike = globalThis.fetch.bind(globalThis);

/** Notes a request that found no fixture, for `takeMisses`. */
export function noteMiss(method: string, url: string): void {
  misses.push(`${method} ${url}`);
}

/**
 * Requests that found no fixture since the last call, which empties the list. The client reads a
 * replay error as a network failure and retries, so `setup.ts` fails the test from this list instead.
 */
export function takeMisses(): string[] {
  return misses.splice(0);
}

function toResponse(fixture: Fixture): Response {
  const headers: Record<string, string> = {};
  if (fixture.response.contentType) headers['content-type'] = fixture.response.contentType;
  if (fixture.response.retryAfter) headers['retry-after'] = fixture.response.retryAfter;
  // A null body, so an empty response gets no invented content type. Response() refuses a body
  // with 204/304; upstream doesn't send those for these endpoints.
  return new Response(fixture.response.body === '' ? null : fixture.response.body, { status: fixture.response.status, headers });
}

/**
 * A fetch for `GenomeNexusClient` that replays fixtures, or records them when `record` is true
 * (`GN_RECORD=1`). A missing fixture is an error, recorded for `takeMisses`; replay never reaches the
 * network.
 */
export function replayFetch(
  dir: string = FIXTURE_DIR,
  record: boolean = process.env['GN_RECORD'] === '1',
  live: FetchLike = liveFetch,
): FetchLike {
  return async (url, init) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? init.body : null;
    const file = join(dir, fixtureName(method, url, body));
    if (record) {
      const res = await live(url, init);
      const fixture: Fixture = {
        request: { method, url, body },
        response: {
          status: res.status,
          contentType: res.headers.get('content-type'),
          retryAfter: res.headers.get('retry-after'),
          body: await res.text(),
        },
      };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
      return toResponse(fixture);
    }
    if (!existsSync(file)) {
      noteMiss(method, url);
      throw new Error(`No fixture for ${method} ${url} (${file}). Add the call to a test file that npm run fixtures:record runs, and run it.`);
    }
    return toResponse(JSON.parse(readFileSync(file, 'utf8')) as Fixture);
  };
}
