// annotate_variants_batch (spec A10–A14, E7): one row per input, in input order (A11). Genomic HGVS and
// chromosome/start/end/ref/alt rows go to upstream in batch requests, in chunks; rsID, gene and transcript rows
// are resolved one at a time (A12). Each row then goes through annotate_variant's steps, with no B6 diagnostic
// call. All of the call's upstream requests share one time budget (A13) and one concurrency limit (A12).
import { annotateVariant, type AnnotateArgs, type Annotation, type AnnotateOptions } from './annotate.js';
import { BatchReferences, echoes } from './batchreference.js';
import { Limiter, path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { INCLUDES, upstreamFields, type DataSource, type Include } from './enrich.js';
import { GnError, type ErrorCode } from './errors.js';
import { record, text } from './fields.js';
import { isCoordinateInput, parseVariant, type VariantInput } from './input.js';
import { logUnexpected } from './log.js';
import { ALPHAMISSENSE_NOTE, GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';

export interface BatchArgs {
  readonly variants: readonly string[];
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
  readonly transcripts?: 'selected' | 'all' | undefined;
  readonly include?: readonly Include[] | undefined;
}

export interface RowError {
  readonly code: ErrorCode;
  readonly message: string;
  /** Upstream's own text, quoted as data (X4); null when there is none. */
  readonly upstream_text: string | null;
}

export type RowAnnotation = Omit<Annotation, 'provenance'>;

export interface BatchRow {
  /** The input's position in `variants`, from 0. */
  readonly index: number;
  readonly input: string;
  readonly status: 'annotated' | 'needs_disambiguation' | 'error';
  readonly error: RowError | null;
  /** annotate_variant's result for this input, without the provenance the batch gives once; null for an error. */
  readonly annotation: RowAnnotation | null;
  /** The transcript the row was annotated on, and the sources of its data (E1, E2); null for an error. */
  readonly transcript_id: string | null;
  readonly data_sources: readonly DataSource[];
}

export interface BatchResult {
  readonly rows: readonly BatchRow[];
  readonly warnings: readonly string[];
  readonly provenance: {
    readonly build: Build;
    readonly build_defaulted: boolean;
    readonly upstream_host: string;
    readonly genome_nexus_version: string | null;
    readonly isoform_source: IsoformSource;
    readonly data_notes: readonly string[];
    readonly data_sources: readonly DataSource[];
  };
}

/** Items per batch request. Measured on 2026-12-14 (#88): 50 items on the wrong build took up to 21 s on GRCh37, against the 30 s per-request timeout. */
export const CHUNK_SIZE = 25;
/** E7: a batch item that fails with this message gives no cause, so it is annotated alone once. */
const NO_CAUSE = /^Error from VEP for: /;
/** E7: after this many single annotations give REF_MISMATCH, no more are started. */
const MISMATCH_LIMIT = 3;

type Bulk = { readonly index: number; readonly sent: string; readonly item: string; readonly kind: 'genomic_hgvs' | 'coordinates'; readonly body: unknown };

export async function annotateBatch(client: GenomeNexusClient, config: Config, args: BatchArgs, cancelled?: AbortSignal): Promise<BatchResult> {
  // A10: checked before anything goes upstream.
  if (args.variants.length === 0 || args.variants.length > config.batchMax) {
    throw new GnError('INVALID_INPUT', `variants must list 1 to ${config.batchMax} variants; it has ${args.variants.length}. Split a longer list into several calls.`);
  }
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  const isoform = args.isoform_source ?? config.defaultIsoform;
  if (config.baseUrls[build] === null) {
    // B9, for the call as a whole, before any row is tried.
    throw new GnError('BUILD_UNAVAILABLE', `${build} is turned off on this server. Use the other build only if the variants are on it.`, { build, buildDefaulted: defaulted });
  }
  // A13 and A12: one budget and one concurrency limit for every upstream request of the call.
  const budget = AbortSignal.timeout(config.batchTimeoutMs);
  const ends: Ends = { budget, ms: config.batchTimeoutMs, cancelled };
  const deadline: Deadline = {
    signal: cancelled === undefined ? budget : AbortSignal.any([budget, cancelled]),
    ms: config.batchTimeoutMs,
    limit: new Limiter(config.upstreamConcurrency),
  };
  const rowArgs = (variant: string): AnnotateArgs => ({ variant, genome_build: build, isoform_source: isoform, transcripts: args.transcripts, include: args.include });
  // Asked for once, and only when a row goes upstream (B2: a batch whose rows all fail here calls no one).
  let versionBody: Promise<unknown> | undefined;
  const versionOnce = (): Promise<unknown> => (versionBody ??= version(client, build, deadline));
  // A8: every row's reference comes from the batch's one reference request.
  const refs = new BatchReferences(client, build, args.variants.length, deadline, config.timeoutMs);
  const options = (index: number): AnnotateOptions => ({ diagnose: false, version: versionOnce(), reference: (variant, source) => refs.request(index, variant, source) });
  // A row's result, once final: the reference request no longer waits for it.
  const final = (row: BatchRow): BatchRow => (refs.finished(row.index), row);
  const failed = (index: number, item: string, err: unknown): Promise<BatchRow> => Promise.resolve(final(errorRow(index, item, err)));
  // A8: each attempt at an upstream request made for rows, unless it times out, restarts the quiet period while any of them isn't late.
  const madeFor = (indexes: readonly number[]): Deadline => ({ ...deadline, settled: () => refs.progress(indexes) });
  const annotated = (index: number, item: string, extra: AnnotateOptions = {}): Promise<BatchRow> =>
    settle(index, item, annotateVariant(client, config, rowArgs(item), madeFor([index]), { ...options(index), ...extra }), ends).then(final);

  const rows: Promise<BatchRow>[] = new Array<Promise<BatchRow>>(args.variants.length);
  const bulk: Bulk[] = [];
  args.variants.forEach((item, index) => {
    let input: VariantInput;
    try {
      input = parseVariant(item);
    } catch (err) {
      rows[index] = failed(index, item, err);
      return;
    }
    if (isCoordinateInput(input) && args.genome_build === undefined) {
      rows[index] = failed(index, item, new GnError('INVALID_INPUT', 'genome_build is required for genomic HGVS, chromosome/start/end/ref/alt and rsID input. Give "GRCh37" or "GRCh38" for the batch.'));
      return;
    }
    if (input.kind === 'genomic_hgvs' || input.kind === 'coordinates') {
      const sent = input.kind === 'genomic_hgvs' ? input.hgvsg : [input.chromosome, input.start, input.end, input.ref, input.alt].join(',');
      bulk.push({ index, item, sent, kind: input.kind, body: input });
      return;
    }
    // A12: rsID, gene and transcript rows are resolved one at a time.
    rows[index] = annotated(index, item);
  });

  const includes = INCLUDES.filter((i) => args.include?.includes(i));
  const query = { isoformOverrideSource: isoform, fields: upstreamFields(includes) };
  // E7: items upstream failed without a cause are annotated alone, as each chunk answers, until three of those give
  // REF_MISMATCH. A repeated item is annotated alone once, and its row copied to the others, which don't wait for a reference.
  const same = new Map<string, Bulk[]>();
  const stopped = new Set<string>();
  const unchecked = (d: Bulk): Promise<BatchRow> => {
    const message = text(record(d.body)['errorMessage']);
    return failed(
      d.index,
      d.item,
      new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) could not annotate ${d.item}, and it wasn't annotated alone to find out why.`, message === null ? {} : { upstreamText: message }),
    );
  };
  const singles = reQueries(config.upstreamConcurrency, (b) => {
    const row = annotated(b.index, b.item);
    // A row waiting for its reference annotated, so it isn't a REF_MISMATCH: the next can start.
    return { row, paused: Promise.race([row, refs.asked(b.index)]).then((r) => (r === undefined ? null : r)) };
  }, (b) => {
    stopped.add(b.sent);
    for (const d of same.get(b.sent) ?? [b]) rows[d.index] = unchecked(d);
  });
  const requery = (b: Bulk): void => {
    const group = same.get(b.sent);
    if (group === undefined) {
      same.set(b.sent, [b]);
      singles.add(b);
      return;
    }
    group.push(b);
    if (stopped.has(b.sent)) rows[b.index] = unchecked(b);
    else refs.finished(b.index);
  };
  if (bulk.length > 0) void versionOnce();
  const bulkRows = chunks(bulk).map(async (chunk) => {
    let items: unknown[];
    try {
      items = await sendChunk(client, build, chunk, query, madeFor(chunk.map((b) => b.index)));
    } catch (err) {
      for (const b of chunk) rows[b.index] = failed(b.index, b.item, timedOut(err, ends));
      return;
    }
    chunk.forEach((b, i) => {
      const item = record(items[i]);
      const message = text(item['errorMessage']);
      if (item['successfully_annotated'] !== true && message !== null && NO_CAUSE.test(message)) requery({ ...b, body: item });
      // A successful item is mapped as annotate_variant would; a failed one gets E7's code, with no B6 call.
      else rows[b.index] = annotated(b.index, b.item, { body: item });
    });
  });
  const copies = (b: Bulk, row: Promise<BatchRow>): [number, Promise<BatchRow>][] =>
    (same.get(b.sent) ?? [b]).map((d) => [d.index, d === b ? row : row.then((r) => ({ ...r, index: d.index, input: d.item }))]);
  let single: Awaited<ReturnType<typeof singles.close>>;
  let done: BatchRow[];
  try {
    await Promise.all(bulkRows);
    single = await singles.close();
    for (const [b, row] of single.done) for (const [index, copy] of copies(b, row)) rows[index] = copy;
    done = await Promise.all(rows);
  } finally {
    // A8: clear the quiet-period timer when the call ends. On the normal path every row has finished, so none can
    // ask again and start a new one; settle catches row errors, so nothing above is expected to throw.
    refs.close();
  }

  const warnings: string[] = [];
  const mismatched = single.done.filter(([b]) => done[b.index]?.error?.code === 'REF_MISMATCH').length;
  if (mismatched >= MISMATCH_LIMIT) {
    warnings.push(
      `${mismatched} variants of this batch gave REF_MISMATCH when annotated alone, so the batch may be on the wrong build: is it ${build === 'GRCh37' ? 'GRCh38' : 'GRCh37'}? ` +
        (single.skipped.length > 0 ? `${single.skipped.length} more that upstream failed without a cause weren't annotated alone. ` : '') +
        "The server doesn't switch builds by itself.",
    );
  }
  const versions = versionBody === undefined ? null : await versionBody;
  return {
    rows: done,
    warnings,
    provenance: {
      build,
      build_defaulted: defaulted,
      upstream_host: upstreamHost(config, build),
      genome_nexus_version: versionOf(versions),
      isoform_source: isoform,
      data_notes: build === 'GRCh38' ? [GRCH38_NOTE, ALPHAMISSENSE_NOTE] : [],
      data_sources: union(done.flatMap((r) => r.data_sources)),
    },
  };
}

/** The bulk rows in chunks of at most CHUNK_SIZE, genomic HGVS and chromosome/start/end/ref/alt apart, since they go to different endpoints. */
function chunks(bulk: readonly Bulk[]): Bulk[][] {
  const out: Bulk[][] = [];
  for (const kind of ['genomic_hgvs', 'coordinates'] as const) {
    const of = bulk.filter((b) => b.kind === kind);
    for (let i = 0; i < of.length; i += CHUNK_SIZE) out.push(of.slice(i, i + CHUNK_SIZE));
  }
  return out;
}

/**
 * One batch request. Upstream answers each item in the order sent, echoing it as `originalVariantQuery`; GRCh38
 * answers a repeated item once, so each distinct item is sent once and its answer given to every row that sent it.
 */
async function sendChunk(client: GenomeNexusClient, build: Build, chunk: readonly Bulk[], query: Readonly<Record<string, string>>, deadline: Deadline): Promise<unknown[]> {
  const coordinates = chunk[0]?.kind === 'coordinates';
  const sent = [...new Set(chunk.map((b) => b.sent))];
  const body = coordinates
    ? sent.map((s) => {
        const [chromosome, start, end, referenceAllele, variantAllele] = s.split(',');
        return { chromosome, start: Number(start), end: Number(end), referenceAllele, variantAllele };
      })
    : sent;
  const answer = await client.request(build, { method: 'POST', path: coordinates ? path`/annotation/genomic` : path`/annotation`, query, body }, deadline);
  if (!echoes(answer, sent)) {
    throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) answered a batch request in an unexpected form, so its variants weren't annotated. Try again later.`);
  }
  return chunk.map((b) => answer[sent.indexOf(b.sent)]);
}

/**
 * E7's single annotations, at most `concurrency` at once, in the order they are added. None is started once
 * MISMATCH_LIMIT have given REF_MISMATCH; those already started keep their results. A row that annotated and
 * waits for the batch's reference request (A8) can't be a REF_MISMATCH, so its worker moves on rather than wait
 * for it. Items are added as chunks answer; `close` says no more will come, and resolves once every one is started or skipped.
 */
function reQueries(
  concurrency: number,
  run: (b: Bulk) => { row: Promise<BatchRow>; paused: Promise<BatchRow | null> },
  skip: (b: Bulk) => void,
): { add: (b: Bulk) => void; close: () => Promise<{ done: [Bulk, Promise<BatchRow>][]; skipped: Bulk[] }> } {
  const queue: Bulk[] = [];
  const done: [Bulk, Promise<BatchRow>][] = [];
  const skipped: Bulk[] = [];
  let mismatches = 0;
  let closed = false;
  // Wakes idle workers when an item is added or the queue closes.
  let wake = (): void => {};
  let more = new Promise<void>((resolve) => (wake = resolve));
  const signal = (): void => {
    const woken = wake;
    more = new Promise<void>((resolve) => (wake = resolve));
    woken();
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const b = queue.shift();
      if (b === undefined) {
        if (closed) return;
        await more;
        continue;
      }
      if (mismatches >= MISMATCH_LIMIT) {
        skipped.push(b);
        skip(b);
        continue;
      }
      const { row, paused } = run(b);
      done.push([b, row]);
      if ((await paused)?.error?.code === 'REF_MISMATCH') mismatches++;
    }
  };
  const workers = Promise.all(Array.from({ length: concurrency }, worker));
  return {
    add: (b) => {
      queue.push(b);
      signal();
    },
    close: async () => {
      closed = true;
      signal();
      await workers;
      return { done, skipped };
    },
  };
}

/** A row from one input's annotation; any failure is the row's own error (A11). */
async function settle(index: number, input: string, work: Promise<Annotation>, ends: Ends): Promise<BatchRow> {
  try {
    const a = await work;
    const { provenance, ...annotation } = a;
    return { index, input, status: a.status, error: null, annotation, transcript_id: provenance.transcript_id, data_sources: provenance.data_sources };
  } catch (err) {
    return errorRow(index, input, timedOut(err, ends));
  }
}

/** What can end a batch call early: its time budget (A13), or the client cancelling it. */
interface Ends {
  readonly budget: AbortSignal;
  readonly ms: number;
  readonly cancelled: AbortSignal | undefined;
}

/** A13: a row still waiting when the budget runs out, or when the client cancels the call, is UPSTREAM_TIMEOUT, saying which. */
function timedOut(err: unknown, ends: Ends): unknown {
  if (!(err instanceof GnError) || err.code !== 'UPSTREAM_TIMEOUT') return err;
  if (ends.budget.aborted) return new GnError('UPSTREAM_TIMEOUT', `The batch's time budget of ${ends.ms / 1000} s ran out before this variant was annotated. Annotate it again, or send fewer variants per call.`);
  if (ends.cancelled?.aborted === true) return new GnError('UPSTREAM_TIMEOUT', 'The call was cancelled before this variant was annotated.');
  return err;
}

function errorRow(index: number, input: string, err: unknown): BatchRow {
  const error: RowError =
    err instanceof GnError
      ? { code: err.code, message: err.message, upstream_text: err.details.upstreamText ?? null }
      : // X5: an unexpected error's message could hold the variant, so only its type is logged.
        (logUnexpected(err instanceof Error ? err.name : typeof err),
        { code: 'UPSTREAM_ERROR', message: 'The server failed unexpectedly on this variant. Try it again; if it fails again, the server has a bug.', upstream_text: null });
  return { index, input, status: 'error', error, annotation: null, transcript_id: null, data_sources: [] };
}

/** Each source once, in first-seen order. */
function union(sources: readonly DataSource[]): DataSource[] {
  const seen = new Map<string, DataSource>();
  for (const s of sources) {
    const key = JSON.stringify(s);
    if (!seen.has(key)) seen.set(key, s);
  }
  return [...seen.values()];
}

/** The text summary: one line per row, then the batch's warnings. */
export function summarizeBatch(r: BatchResult): string {
  const p = r.provenance;
  const counts = (['annotated', 'needs_disambiguation', 'error'] as const).map((s) => `${r.rows.filter((row) => row.status === s).length} ${s}`).join(', ');
  const lines = [`${r.rows.length} variants on ${p.build}${p.build_defaulted ? ', the configured default' : ''} (${p.isoform_source} isoforms): ${counts}.`];
  for (const row of r.rows) {
    const a = row.annotation;
    if (row.error !== null) lines.push(`${row.index}. ${row.input}: ${row.error.code}: ${row.error.message}`);
    else if (a !== null && row.status === 'needs_disambiguation') lines.push(`${row.index}. ${row.input}: needs disambiguation, ${a.candidates?.length ?? 0} candidates (see its annotation).`);
    else if (a !== null) {
      const gene = a.gene.symbol === null ? '' : `${a.gene.symbol} `;
      const change = a.transcript.protein_change ?? a.transcript.hgvsc ?? 'no protein change';
      lines.push(`${row.index}. ${row.input}: ${gene}${change}, ${a.transcript.consequence ?? 'consequence unknown'}, on ${row.transcript_id ?? 'no transcript'}${a.warnings.length > 0 ? ` (${a.warnings.length} warnings)` : ''}.`);
    }
  }
  for (const warning of r.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}
