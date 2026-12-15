import { describe, expect, it, vi } from 'vitest';
import { GenomeNexusClient, Limiter, callDeadline, path, retryAfterSeconds, type Deadline, type FetchLike, type UpstreamPath } from '../src/client.js';
import { loadConfig, type Config } from '../src/config.js';
import { GnError } from '../src/errors.js';

type Step = Response | Error | 'hang' | ((init: RequestInit) => Promise<Response>);

/** A fetch that plays the given steps in order and records each call. */
function fakeFetch(...steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: FetchLike = (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error('no step');
    if (typeof step === 'function') return step(init);
    if (step === 'hang') {
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step.clone());
  };
  return { fn, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(fetch: FetchLike, env: Record<string, string> = {}, now?: () => number, retryDelayMs = 0): GenomeNexusClient {
  const config: Config = loadConfig({ GENOME_NEXUS_TIMEOUT_MS: '50', ...env });
  return new GenomeNexusClient(config, { fetch, retryDelayMs, ...(now ? { now } : {}) });
}

async function failure(p: Promise<unknown>): Promise<GnError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GnError) return e;
    throw e;
  }
  throw new Error('expected a GnError');
}

const call = (): Deadline => callDeadline(10_000);

/** Headers at once, then a body that never ends; reading it fails only when the request is aborted. */
const stalledBody = (init: RequestInit): Promise<Response> =>
  Promise.resolve(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial"'));
          init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        },
      }),
      { status: 200 },
    ),
  );

/** A response that arrives after `ms`. */
const after = (ms: number, res: Response) => (): Promise<Response> =>
  new Promise((resolve) => setTimeout(() => resolve(res), ms));

describe('path (X1, U1)', () => {
  it('URL-encodes every interpolated value', () => {
    expect(path`/annotation/${'7:g.140453136A>T'}`.value).toBe('/annotation/7%3Ag.140453136A%3ET');
    expect(path`/annotation/${'../version?x=1#y'}`.value).toBe('/annotation/..%2Fversion%3Fx%3D1%23y');
  });

  it('refuses /annotation/summary', () => {
    expect(() => path`/annotation/summary/${'x'}`).toThrow(/U1/);
    expect(() => path`/annotation/summary`).toThrow(/U1/);
    expect(() => path`/annotation/${'summary'}`).toThrow(/U1/);
    expect(path`/annotation/${'summary-x'}`.value).toBe('/annotation/summary-x');
  });

  it('refuses paths that upstream routes to /annotation/summary', () => {
    for (const forged of ['/annotation//summary/x', '/annotation/./summary', '//annotation/summary/x', '/x/../annotation/summary', '/annotation/%73ummary', '/Annotation/Summary/x']) {
      expect(() => path([forged] as unknown as TemplateStringsArray), forged).toThrow(/U1/);
    }
    expect(() => path`/annotation/summary;x/${'v'}`).toThrow(/U1/);
    expect(path`/annotation/${'summary;x'}`.value).toBe('/annotation/summary%3Bx');
  });

  it('must start with a slash, and refuses empty, . and .. values', () => {
    expect(() => path`${'.evil.example'}/x`).toThrow(/start with/);
    expect(() => path`annotation/${'x'}`).toThrow(/start with/);
    for (const v of ['', '.', '..']) expect(() => path`/annotation/${v}`).toThrow(/Invalid path segment/);
    expect(path`/annotation/${'...'}`.value).toBe('/annotation/...');
  });

  it('is checked again by the client, so a hand-built path cannot reach /annotation/summary', async () => {
    const { fn, calls } = fakeFetch(json({}));
    const forged = { value: '/annotation/summary/x' } as UpstreamPath;
    await expect(client(fn).request('GRCh37', { path: forged }, call())).rejects.toThrow(/U1/);
    expect(calls).toHaveLength(0);
  });
});

describe('GenomeNexusClient', () => {
  it('sends each build to its own base URL with the query (B1)', async () => {
    const { fn, calls } = fakeFetch(json({ ok: 1 }));
    const c = client(fn, { GENOME_NEXUS_BASE_URL_GRCH38: 'http://localhost:9/gn38/' });
    await c.request('GRCh37', { path: path`/annotation/${'1:g.1A>T'}`, query: { isoformOverrideSource: 'mskcc' } }, call());
    await c.request('GRCh38', { path: path`/annotation/${'1:g.1A>T'}` }, call());
    expect(calls.map((x) => x.url)).toEqual([
      'https://www.genomenexus.org/annotation/1%3Ag.1A%3ET?isoformOverrideSource=mskcc',
      'http://localhost:9/gn38/annotation/1%3Ag.1A%3ET',
    ]);
  });

  it('returns BUILD_UNAVAILABLE for a disabled build without calling it (B9)', async () => {
    const { fn, calls } = fakeFetch(json({}));
    const e = await failure(client(fn, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }).request('GRCh38', { path: path`/version` }, call()));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
    expect(e.message).toContain('GRCh37');
    expect(calls).toHaveLength(0);
  });

  it("calls the deadline's settled for each attempt that's answered or fails to connect, and not for one that times out or a request refused before it's sent (A8)", async () => {
    const counted = (): { deadline: Deadline; count: () => number } => {
      let n = 0;
      return { deadline: { ...call(), settled: () => n++ }, count: () => n };
    };
    // [steps, attempts, settled]: answered at once; answered on the retry; a status twice; a status, then a
    // timeout (50 ms); timed out twice; failed to connect twice; rate-limited (no retry).
    const cases: [Step[], number, number][] = [
      [[json({})], 1, 1],
      [[json({}, 503), json({})], 2, 2],
      [[json({}, 503)], 2, 2],
      [[json({}, 503), 'hang'], 2, 1],
      [['hang'], 2, 0],
      [[new TypeError('fetch failed')], 2, 2],
      [[json({}, 429)], 1, 1],
    ];
    for (const [steps, attempts, settled] of cases) {
      const { fn, calls } = fakeFetch(...steps);
      const { deadline, count } = counted();
      await client(fn).request('GRCh37', { path: path`/version` }, deadline).catch(() => null);
      expect([calls.length, count()]).toEqual([attempts, settled]);
    }
    // Refused before it's sent: a disabled build, and a slot wait cut short by a deadline already past (A12).
    const { fn, calls } = fakeFetch(json({}));
    const disabled = counted();
    await client(fn, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }).request('GRCh38', { path: path`/version` }, disabled.deadline).catch(() => null);
    const past = counted();
    await client(fn).request('GRCh37', { path: path`/version` }, { ...past.deadline, signal: AbortSignal.abort(), limit: new Limiter(1) }).catch(() => null);
    expect([calls.length, disabled.count(), past.count()]).toEqual([0, 0, 0]);
  });

  it('asks for JSON, which spec I7 relies on (F24)', async () => {
    const { fn, calls } = fakeFetch(json({}));
    await client(fn).request('GRCh37', { path: path`/version` }, call());
    expect(calls[0]?.init.headers).toEqual({ accept: 'application/json' });
  });

  it('POSTs JSON', async () => {
    const { fn, calls } = fakeFetch(json([]));
    await client(fn).request('GRCh37', { method: 'POST', path: path`/annotation`, body: ['1:g.1A>T'] }, call());
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.body).toBe('["1:g.1A>T"]');
    expect(calls[0]?.init.headers).toMatchObject({ 'content-type': 'application/json' });
  });

  it('does not follow redirects, and reports one as UPSTREAM_ERROR without retrying (B1, E5a)', async () => {
    const { fn, calls } = fakeFetch(new Response('', { status: 301, headers: { location: 'https://elsewhere.example/' } }));
    const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details).toEqual({ status: 301 });
    expect(calls).toHaveLength(1);
  });

  describe('retries once (E5)', () => {
    it.each([502, 503, 504])('after HTTP %i, then succeeds', async (status) => {
      const { fn, calls } = fakeFetch(new Response('', { status }), json({ ok: 1 }));
      await expect(client(fn).request('GRCh37', { path: path`/version` }, call())).resolves.toEqual({ ok: 1 });
      expect(calls).toHaveLength(2);
    });

    it('after a network error, then gives UPSTREAM_ERROR', async () => {
      const { fn, calls } = fakeFetch(new TypeError('fetch failed'));
      expect((await failure(client(fn).request('GRCh37', { path: path`/version` }, call()))).code).toBe('UPSTREAM_ERROR');
      expect(calls).toHaveLength(2);
    });

    it('after HTTP 503 twice, gives UPSTREAM_ERROR with the status', async () => {
      const { fn, calls } = fakeFetch(new Response('Service Unavailable', { status: 503 }));
      const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
      expect(e.code).toBe('UPSTREAM_ERROR');
      expect(e.message).toBe('Genome Nexus (GRCh37) failed with HTTP 503. It may be overloaded or down; try again later.');
      expect(e.details).toEqual({ status: 503, upstreamText: 'Service Unavailable' });
      expect(calls).toHaveLength(2);
    });

    it('takes the code from the last attempt', async () => {
      const a = fakeFetch('hang', new Response('', { status: 503 }));
      expect((await failure(client(a.fn).request('GRCh37', { path: path`/version` }, call()))).code).toBe('UPSTREAM_ERROR');
      const b = fakeFetch(new Response('', { status: 503 }), 'hang');
      expect((await failure(client(b.fn).request('GRCh37', { path: path`/version` }, call()))).code).toBe('UPSTREAM_TIMEOUT');
      expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
    });

    it('after a request timeout, then succeeds', async () => {
      const { fn, calls } = fakeFetch('hang', json({ ok: 1 }));
      await expect(client(fn).request('GRCh37', { path: path`/version` }, call())).resolves.toEqual({ ok: 1 });
      expect(calls).toHaveLength(2);
    });

    it('after two timeouts, gives UPSTREAM_TIMEOUT', async () => {
      const { fn, calls } = fakeFetch('hang');
      const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
      expect(e.code).toBe('UPSTREAM_TIMEOUT');
      expect(e.message).toContain('after one retry');
      expect(calls).toHaveLength(2);
    });

    it('times out a body that stalls after the headers', async () => {
      const { fn, calls } = fakeFetch(stalledBody);
      expect((await failure(client(fn).request('GRCh37', { path: path`/version` }, call()))).code).toBe('UPSTREAM_TIMEOUT');
      expect(calls).toHaveLength(2);
    });

    it('leaves no timer behind', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { fn } = fakeFetch(new TypeError('fetch failed'), json({ ok: 1 }));
        await client(fn).request('GRCh37', { path: path`/version` }, { signal: new AbortController().signal, ms: 60_000 });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('does not retry (E5a)', () => {
    it('HTTP 429 reads an HTTP-date Retry-After against the current time', async () => {
      const at = new Date(Date.now() + 30_000).toUTCString();
      const { fn } = fakeFetch(json({}, 429, { 'retry-after': at }));
      const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
      expect(e.details.retryAfterSeconds).toBeGreaterThanOrEqual(28);
      expect(e.details.retryAfterSeconds).toBeLessThanOrEqual(31);
    });

    it('HTTP 429 gives RATE_LIMITED with Retry-After', async () => {
      const { fn, calls } = fakeFetch(json({}, 429, { 'retry-after': '7' }));
      const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
      expect(e.code).toBe('RATE_LIMITED');
      expect(e.details).toEqual({ status: 429, retryAfterSeconds: 7 });
      expect(calls).toHaveLength(1);
    });

    it.each([400, 404, 500])('HTTP %i gives UPSTREAM_ERROR with the status and sanitized text', async (status) => {
      const { fn, calls } = fakeFetch(new Response(`{"message":"bad\u0007 ${'x'.repeat(600)}"}`, { status }));
      const e = await failure(client(fn).request('GRCh37', { path: path`/version` }, call()));
      expect(e.code).toBe('UPSTREAM_ERROR');
      expect(e.message).toBe(`Genome Nexus (GRCh37) failed with HTTP ${status}. Check the input; if it looks right, try again later.`);
      expect(e.details.status).toBe(status);
      expect(Array.from(e.details.upstreamText ?? '')).toHaveLength(500);
      expect(e.details.upstreamText).not.toMatch(/\p{Cc}/u);
      expect(calls).toHaveLength(1);
    });
  });

  it('stops at the call deadline without retrying (E5b)', async () => {
    const { fn, calls } = fakeFetch('hang');
    const c = client(fn, { GENOME_NEXUS_TIMEOUT_MS: '10000' });
    const e = await failure(c.request('GRCh37', { path: path`/version` }, callDeadline(30)));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(e.message).toContain('longer than 0.03 s across its upstream requests');
    expect(calls).toHaveLength(1);
  });

  it('stops at the call deadline during the pause before a retry (E5b)', async () => {
    const { fn, calls } = fakeFetch(new Response('', { status: 503 }), json({ ok: 1 }));
    const started = Date.now();
    const e = await failure(client(fn, {}, undefined, 10_000).request('GRCh37', { path: path`/version` }, callDeadline(50)));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(calls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('stops at the call deadline during the retry itself (E5b)', async () => {
    const { fn, calls } = fakeFetch(new Response('', { status: 503 }), 'hang');
    const c = client(fn, { GENOME_NEXUS_TIMEOUT_MS: '10000' });
    const e = await failure(c.request('GRCh37', { path: path`/version` }, callDeadline(80)));
    expect(e.message).toContain('across its upstream requests');
    expect(calls).toHaveLength(2);
  });

  it('counts every request of a call against one deadline (E5b)', async () => {
    const { fn, calls } = fakeFetch(after(50, json({ ok: 1 })), 'hang');
    const c = client(fn, { GENOME_NEXUS_TIMEOUT_MS: '10000' });
    const deadline = callDeadline(100);
    await expect(c.request('GRCh37', { path: path`/version` }, deadline)).resolves.toEqual({ ok: 1 });
    const e = await failure(c.request('GRCh37', { path: path`/x` }, deadline));
    expect(e.message).toContain('longer than 0.1 s across its upstream requests');
    expect(calls).toHaveLength(2);
  });

  it('leaves no timer behind when the deadline cuts the pause short (E5b)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { fn } = fakeFetch(new Response('', { status: 503 }));
      const deadline = new AbortController();
      const pending = failure(client(fn, {}, undefined, 10_000).request('GRCh37', { path: path`/version` }, { signal: deadline.signal, ms: 60_000 }));
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1); // the pause
      deadline.abort();
      expect((await pending).code).toBe('UPSTREAM_TIMEOUT');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to start a request once the call deadline has passed (E5b)', async () => {
    const { fn, calls } = fakeFetch(json({}));
    const done = new AbortController();
    done.abort();
    expect((await failure(client(fn).request('GRCh37', { path: path`/version` }, { signal: done.signal, ms: 60_000 }))).code).toBe('UPSTREAM_TIMEOUT');
    expect(calls).toHaveLength(0);
  });

  describe('non-JSON bodies (E6)', () => {
    it('HTML with HTTP 200 gives UPSTREAM_NON_JSON', async () => {
      const { fn } = fakeFetch(new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
      expect((await failure(client(fn).request('GRCh37', { path: path`/x` }, call()))).code).toBe('UPSTREAM_NON_JSON');
    });

    it('an empty body gives null only when allowed (F23)', async () => {
      const { fn } = fakeFetch(new Response('', { status: 200 }));
      await expect(client(fn).request('GRCh37', { path: path`/x`, allowEmpty: true }, call())).resolves.toBeNull();
      expect((await failure(client(fn).request('GRCh37', { path: path`/x` }, call()))).code).toBe('UPSTREAM_NON_JSON');
    });
  });

  describe('/version cache (U2)', () => {
    it('caches per build for at most one hour', async () => {
      let now = 0;
      const { fn, calls } = fakeFetch(json({ v: 1 }));
      const c = client(fn, {}, () => now);
      await c.version('GRCh37', call());
      now = 3_599_999;
      await c.version('GRCh37', call());
      expect(calls).toHaveLength(1);
      await c.version('GRCh38', call());
      expect(calls).toHaveLength(2);
      now = 3_600_000;
      await c.version('GRCh37', call());
      expect(calls).toHaveLength(3);
    });

    it('hands out copies, so a caller cannot change the cache', async () => {
      const { fn } = fakeFetch(json({ v: 1 }));
      const c = client(fn);
      const first = (await c.version('GRCh37', call())) as { v: number };
      first.v = 2;
      expect(await c.version('GRCh37', call())).toEqual({ v: 1 });
    });

    it('caches nothing else', async () => {
      const { fn, calls } = fakeFetch(json({}));
      const c = client(fn);
      await c.request('GRCh37', { path: path`/version` }, call());
      await c.request('GRCh37', { path: path`/version` }, call());
      await c.request('GRCh37', { path: path`/annotation/${'1:g.1A>T'}` }, call());
      await c.request('GRCh37', { path: path`/annotation/${'1:g.1A>T'}` }, call());
      expect(calls).toHaveLength(4);
    });
  });

  it('writes nothing to the console (X5)', async () => {
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const { fn } = fakeFetch(new Response('', { status: 500 }));
    await failure(client(fn).request('GRCh37', { path: path`/annotation/${'secret-variant'}` }, call()));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('retryAfterSeconds', () => {
  it('reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    expect(retryAfterSeconds('12', now)).toBe(12);
    expect(retryAfterSeconds('Thu, 10 Dec 2026 00:00:30 GMT', now)).toBe(30);
    expect(retryAfterSeconds('Wed, 09 Dec 2026 00:00:00 GMT', now)).toBe(0);
    expect(retryAfterSeconds('soon', now)).toBeUndefined();
    for (const loose of ['Retry 5', '1.5', '-1', '2026-12-10T00:00:30Z']) expect(retryAfterSeconds(loose, now), loose).toBeUndefined();
    expect(retryAfterSeconds(null, now)).toBeUndefined();
  });
});

describe('Limiter (A12)', () => {
  it('lets at most its size hold a slot, and hands a released slot to the next waiter in order', async () => {
    const limit = new Limiter(2);
    const signal = new AbortController().signal;
    const first = await limit.acquire(signal);
    const second = await limit.acquire(signal);
    const order: string[] = [];
    const third = limit.acquire(signal).then((release) => (order.push('third'), release));
    const fourth = limit.acquire(signal).then((release) => (order.push('fourth'), release));
    await Promise.resolve();
    expect(order).toEqual([]);
    first();
    first(); // a second release of the same slot does nothing
    const r3 = await third;
    await Promise.resolve();
    expect(order).toEqual(['third']);
    second();
    const r4 = await fourth;
    expect(order).toEqual(['third', 'fourth']);
    // The handed-over slots are still held: a new caller waits.
    let late = false;
    const fifth = limit.acquire(signal).then((release) => ((late = true), release));
    await Promise.resolve();
    expect(late).toBe(false);
    r3();
    (await fifth)();
    r4();
    // Both slots are free again: two acquire at once.
    await Promise.all([limit.acquire(signal), limit.acquire(signal)]);
  });

  it('rejects a waiter whose signal aborts, and gives its place to the next', async () => {
    const limit = new Limiter(1);
    const free = new AbortController().signal;
    const held = await limit.acquire(free);
    const stop = new AbortController();
    const gaveUp = limit.acquire(stop.signal);
    const next = limit.acquire(free);
    stop.abort();
    await expect(gaveUp).rejects.toThrow('aborted');
    held();
    await expect(next).resolves.toBeTypeOf('function');
    await expect(limit.acquire(AbortSignal.abort())).rejects.toThrow('aborted');
  });

  it('holds a slot for each request in flight, and a timed-out wait is UPSTREAM_TIMEOUT (A12, A13)', async () => {
    const limit = new Limiter(1);
    const { fn, calls } = fakeFetch('hang');
    const client = new GenomeNexusClient(loadConfig({}), { fetch: fn, retryDelayMs: 0 });
    const controller = new AbortController();
    const deadline: Deadline = { signal: controller.signal, ms: 1000, limit };
    const first = client.request('GRCh37', { path: path`/version` }, deadline).catch((e: unknown) => e);
    const second = client.request('GRCh37', { path: path`/version` }, deadline).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toHaveLength(1);
    controller.abort();
    for (const e of await Promise.all([first, second])) expect(e).toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
    expect(calls).toHaveLength(1);
  });
});
