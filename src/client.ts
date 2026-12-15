// HTTP client for the Genome Nexus REST API: one base URL per build (B1, B9), one retry on
// timeouts and transient failures (E5), no retry on other statuses (E5a), a deadline per tool
// call (E5b), JSON only (E6), never /annotation/summary (U1), a one-hour /version cache (U2),
// and URLs built only from URL-encoded values (X1). It logs nothing (X5).
import type { Build, Config } from './config.js';
import { GnError } from './errors.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

declare const upstreamPathBrand: unique symbol;

/** An upstream path made by `path`, so every interpolated value is URL-encoded (X1). */
export interface UpstreamPath {
  readonly value: string;
  readonly [upstreamPathBrand]: true;
}

const SUMMARY = /^\/annotation\/summary(?:\/|$)/i;

/**
 * The path as upstream routes it: repeated slashes collapsed, dot segments resolved, `;` path
 * parameters dropped, escapes decoded.
 */
function routedPath(value: string): string {
  const resolved = new URL(value.replace(/\/+/g, '/'), 'http://x').pathname.replace(/;[^/]*/g, '').replace(/\/+/g, '/');
  try {
    return decodeURIComponent(resolved);
  } catch {
    return resolved;
  }
}

function refuseSummary(value: string): void {
  // U1: the summary endpoint answers bad input with HTTP 200 and HTML (F3) and fails whole batches (F5).
  // Upstream also routes /annotation//summary, /annotation/./summary and /annotation/summary;x to it.
  if (SUMMARY.test(routedPath(value))) throw new Error('Never call /annotation/summary (spec U1); use /annotation.');
}

/**
 * Tagged template for upstream paths: path`/annotation/${variant}` encodes `variant`. The path must
 * start with `/`, and a value may not be empty, `.` or `..`, so no value can change the host or
 * climb out of the path.
 */
export function path(strings: TemplateStringsArray, ...values: readonly (string | number)[]): UpstreamPath {
  let value = strings[0] ?? '';
  if (!value.startsWith('/')) throw new Error('An upstream path must start with "/".');
  values.forEach((v, i) => {
    const s = String(v);
    if (s === '' || s === '.' || s === '..') throw new Error(`Invalid path segment: "${s}".`);
    value += encodeURIComponent(s) + (strings[i + 1] ?? '');
  });
  refuseSummary(value);
  return { value } as UpstreamPath;
}

export interface UpstreamRequest {
  readonly method?: 'GET' | 'POST';
  readonly path: UpstreamPath;
  readonly query?: Readonly<Record<string, string>>;
  /** JSON request body, for POST. */
  readonly body?: unknown;
  /** Return `null` for an empty 2xx body instead of failing with `UPSTREAM_NON_JSON` (F23). */
  readonly allowEmpty?: boolean;
}

/** A deadline for one tool call, counting every upstream request it makes (E5b). */
export interface Deadline {
  readonly signal: AbortSignal;
  readonly ms: number;
  /** A12: caps the upstream requests in flight across a batch call; each request holds a slot until it settles. */
  readonly limit?: Limiter | undefined;
  /**
   * A8: called each time an attempt at one of these requests (E5's retry is a second attempt) ends other than by being
   * aborted: answered with any status, or failed to connect. Not for an attempt that times out, nor for a request
   * refused before it's sent.
   */
  readonly settled?: (() => void) | undefined;
}

export function callDeadline(ms: number): Deadline {
  return { signal: AbortSignal.timeout(ms), ms };
}

/** At most `size` holders at once. Waiters are served in order; a waiter whose signal aborts gives up its place. */
export class Limiter {
  private active = 0;
  private readonly waiting: { grant: () => void }[] = [];

  constructor(readonly size: number) {}

  /** Resolves with a release function once a slot is free; rejects if `signal` aborts first. */
  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    if (this.active < this.size) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          signal.removeEventListener('abort', stop);
          resolve(this.releaser());
        },
      };
      const stop = () => {
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(new Error('aborted'));
      };
      this.waiting.push(entry);
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  /** A release that hands the slot straight to the next waiter, so no other caller can take it in between. */
  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next === undefined) this.active--;
      else next.grant();
    };
  }
}

export interface ClientOptions {
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** Pause before the retry, in milliseconds. */
  readonly retryDelayMs?: number;
}

const VERSION_TTL_MS = 3_600_000;
const RETRY_STATUSES = new Set([502, 503, 504]);

type Failure = { kind: 'timeout' } | { kind: 'network' } | { kind: 'status'; status: number; text: string };

export class GenomeNexusClient {
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly retryDelayMs: number;
  private readonly versionCache = new Map<Build, { at: number; value: unknown }>();

  constructor(
    private readonly config: Config,
    options: ClientOptions = {},
  ) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => performance.now());
    this.retryDelayMs = options.retryDelayMs ?? 250;
  }

  /**
   * `GET /version` for a build, cached for at most one hour (U2). `fresh` skips the cache, for a check
   * that upstream answers now (A19), and refreshes it.
   */
  async version(build: Build, deadline: Deadline, options: { readonly fresh?: boolean } = {}): Promise<unknown> {
    // `now` is monotonic by default, so setting the clock back cannot stretch the hour.
    const cached = this.versionCache.get(build);
    // Copies, so a caller that changes its result can't change the cache.
    if (options.fresh !== true && cached && this.now() - cached.at < VERSION_TTL_MS) return structuredClone(cached.value);
    const value = await this.request(build, { path: path`/version` }, deadline);
    this.versionCache.set(build, { at: this.now(), value });
    return structuredClone(value);
  }

  /** Sends one request to the build's own base URL and returns the parsed JSON body. */
  async request(build: Build, req: UpstreamRequest, deadline: Deadline): Promise<unknown> {
    refuseSummary(req.path.value);
    const base = this.config.baseUrls[build];
    if (base === null) {
      const other = build === 'GRCh37' ? 'GRCh38' : 'GRCh37';
      throw new GnError(
        'BUILD_UNAVAILABLE',
        `${build} is turned off on this server. Only ${other} is available; use it only if the variant is on ${other}.`,
      );
    }
    const query = req.query && Object.keys(req.query).length > 0 ? `?${new URLSearchParams(req.query)}` : '';
    const url = `${base}${req.path.value}${query}`;
    const init: RequestInit = {
      method: req.method ?? 'GET',
      // A redirect is a status like any other (E5a), and is never followed off the build's host (B1).
      redirect: 'manual',
      // JSON Accept changes upstream's answers: an unknown gene gets 404 with an empty body instead
      // of 200 with HTML (F23, F24), and spec I7 relies on that.
      headers:
        req.body === undefined
          ? { accept: 'application/json' }
          : { accept: 'application/json', 'content-type': 'application/json' },
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
    };

    // A12: in a batch, wait for a slot; the call's own deadline still applies while waiting.
    const release = deadline.limit === undefined ? null : await deadline.limit.acquire(deadline.signal).catch(() => Promise.reject(callTimedOut(deadline)));
    try {
      return await this.send(build, url, init, req, deadline);
    } finally {
      release?.();
    }
  }

  private async send(build: Build, url: string, init: RequestInit, req: UpstreamRequest, deadline: Deadline): Promise<unknown> {
    let failure: Failure = { kind: 'network' };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await this.pause(deadline.signal);
      if (deadline.signal.aborted) throw callTimedOut(deadline);
      const result = await this.attempt(url, init, deadline);
      if (deadline.signal.aborted) throw callTimedOut(deadline);
      if ('ok' in result) return parseBody(build, result.text, req.allowEmpty === true);
      if (result.kind === 'status' && !RETRY_STATUSES.has(result.status)) throw statusError(build, result);
      failure = result;
    }
    // E5: the code reflects the last attempt.
    if (failure.kind === 'timeout') {
      throw new GnError(
        'UPSTREAM_TIMEOUT',
        `Genome Nexus (${build}) did not answer within ${this.config.timeoutMs / 1000} s, after one retry. Try again later.`,
      );
    }
    throw failure.kind === 'status'
      ? statusError(build, failure)
      : new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) could not be reached, after one retry. Try again later.`);
  }

  private async attempt(url: string, init: RequestInit, deadline: Deadline): Promise<{ ok: true; text: string } | Failure> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.config.timeoutMs);
    const signal = AbortSignal.any([deadline.signal, timeout.signal]);
    try {
      const res = await this.fetch(url, { ...init, signal });
      const text = await res.text();
      if (res.ok) return { ok: true, text };
      if (res.status === 429) {
        const retry = retryAfterSeconds(res.headers.get('retry-after'), Date.now());
        throw new GnError(
          'RATE_LIMITED',
          rateLimitedMessage(retry),
          retry === undefined ? { status: 429 } : { status: 429, retryAfterSeconds: retry },
        );
      }
      return { kind: 'status', status: res.status, text };
    } catch (err) {
      if (err instanceof GnError) throw err;
      return signal.aborted ? { kind: 'timeout' } : { kind: 'network' };
    } finally {
      clearTimeout(timer);
      if (!signal.aborted) deadline.settled?.();
    }
  }

  private pause(call: AbortSignal): Promise<void> {
    if (this.retryDelayMs <= 0 || call.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        call.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, this.retryDelayMs);
      call.addEventListener('abort', done, { once: true });
    });
  }
}

function callTimedOut(deadline: Deadline): GnError {
  return new GnError(
    'UPSTREAM_TIMEOUT',
    `The call took longer than ${deadline.ms / 1000} s across its upstream requests. Try again later, or with less work per call.`,
  );
}

function statusError(build: Build, failure: { status: number; text: string }): GnError {
  const advice = RETRY_STATUSES.has(failure.status)
    ? 'It may be overloaded or down; try again later.'
    : 'Check the input; if it looks right, try again later.';
  return new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) failed with HTTP ${failure.status}. ${advice}`, {
    status: failure.status,
    ...(failure.text.trim() ? { upstreamText: failure.text } : {}),
  });
}

function rateLimitedMessage(retry: number | undefined): string {
  if (retry === undefined) return 'Genome Nexus is rate-limiting requests. Wait before trying again.';
  return retry === 0
    ? 'Genome Nexus is rate-limiting requests. Try again shortly.'
    : `Genome Nexus is rate-limiting requests. Try again in ${retry} s.`;
}

/** Seconds from a `Retry-After` header (delta-seconds or HTTP date), or `undefined`. */
export function retryAfterSeconds(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value);
  // Only the IMF-fixdate form (RFC 9110); Date.parse also reads "1.5" or "-1" as dates.
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

function parseBody(build: Build, text: string, allowEmpty: boolean): unknown {
  if (text.trim() === '') {
    if (allowEmpty) return null;
  } else {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // fall through: not JSON
    }
  }
  // E6: upstream answers some bad input with HTTP 200 and HTML (F3, F23).
  throw new GnError(
    'UPSTREAM_NON_JSON',
    `Genome Nexus (${build}) answered with something other than JSON, which usually means it did not recognize the input. Check the input and the build.`,
  );
}
