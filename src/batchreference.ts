// A8 for annotate_variants_batch: every row's reference annotation comes from one more `POST /annotation`, by
// HGVS-g (or, with none, the variant the row was annotated by), sent once every unfinished row that isn't late is
// waiting for its reference, or after a quiet period of GENOME_NEXUS_TIMEOUT_MS in which no row that isn't late has
// asked and no attempt at one of its upstream requests has ended other than by timing out (A5's mskcc summary comes
// from it too). A row that, at such a
// quiet-period send, hasn't finished and has never had an ask sent is late: its asks are refused. Every item was
// annotated on this build already, so even 200 of them answer well within the per-request timeout (#88: about 3 s on
// GRCh37, 12 s on GRCh38).
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, IsoformSource } from './config.js';
import { GnError } from './errors.js';
import { record, text } from './fields.js';
import { LateReference } from './numbering.js';

interface Pending {
  readonly variant: string;
  readonly source: IsoformSource;
  readonly resolve: (item: unknown) => void;
  readonly reject: (err: unknown) => void;
}

export class BatchReferences {
  private readonly open: Set<number>;
  private readonly waiting = new Map<number, Pending[]>();
  private readonly askers = new Map<number, () => void>();
  /** A8: rows that hadn't finished, and had no ask in a request sent when the quiet period ran out, or an earlier one. */
  private readonly late = new Set<number>();
  /** Rows with an ask in a request already sent. */
  private readonly sent = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The reference requests sent, for tests: one unless a row asked again after a send (I4's candidates). */
  sends = 0;

  constructor(
    private readonly client: GenomeNexusClient,
    private readonly build: Build,
    rows: number,
    private readonly deadline: Deadline,
    /** A8: the quiet period, with no ask from a row that isn't late and no attempt at one of its requests ending, after which the request stops waiting (GENOME_NEXUS_TIMEOUT_MS). */
    private readonly quietMs: number,
  ) {
    this.open = new Set(Array.from({ length: rows }, (_, i) => i));
  }

  /** Row `row`'s reference annotation of `variant` with `source`; a failed or late request rejects with its GnError, a late row's ask with LateReference. */
  request(row: number, variant: string, source: IsoformSource): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.late.has(row)) {
        this.askers.get(row)?.();
        reject(new LateReference());
        return;
      }
      this.waiting.set(row, [...(this.waiting.get(row) ?? []), { variant, source, resolve, reject }]);
      this.askers.get(row)?.();
      // Every ask from a row that isn't late starts the quiet period again.
      this.quiet();
      this.sendWhenReady();
    });
  }

  /** An attempt at an upstream request made for `rows` ended, not by timing out: while asks wait, the quiet period starts again if any of them isn't late. */
  progress(rows: readonly number[]): void {
    if (this.timer !== undefined && rows.some((row) => !this.late.has(row))) this.quiet();
  }

  /** Resolves once row `row` asks for a reference (or never, for a row that doesn't). */
  asked(row: number): Promise<undefined> {
    return new Promise((resolve) => this.askers.set(row, () => resolve(undefined)));
  }

  /** Row `row` has its result, so the batch no longer waits for it to ask. */
  finished(row: number): void {
    this.open.delete(row);
    this.sendWhenReady();
  }

  /** The call is over: no timer is left behind. */
  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private quiet(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.send(true), this.quietMs);
  }

  private sendWhenReady(): void {
    if (this.waiting.size === 0 || [...this.open].some((row) => !this.waiting.has(row) && !this.late.has(row))) return;
    this.send(false);
  }

  private send(quiet: boolean): void {
    this.close();
    if (this.waiting.size === 0) return;
    if (quiet) for (const row of this.open) if (!this.waiting.has(row) && !this.sent.has(row)) this.late.add(row);
    for (const row of this.waiting.keys()) this.sent.add(row);
    // In row order, so the request doesn't depend on which row asked first.
    const pending = [...this.waiting.entries()].sort(([a], [b]) => a - b).flatMap(([, p]) => p);
    this.waiting.clear();
    this.sends++;
    // One source per call: the reference source is the other one from the call's isoform source.
    for (const source of new Set(pending.map((p) => p.source))) void this.post(pending.filter((p) => p.source === source), source);
  }

  private async post(pending: readonly Pending[], source: IsoformSource): Promise<void> {
    try {
      // Each variant once: GRCh38 answers a repeated item once.
      const sent = [...new Set(pending.map((p) => p.variant))];
      // Its attempts restart no quiet period: once one request is sent, every unfinished row has an ask sent or is
      // late, so later quiet-period sends make no row late.
      const answer = await this.client.request(
        this.build,
        { method: 'POST', path: path`/annotation`, query: { isoformOverrideSource: source, fields: 'annotation_summary' }, body: sent },
        this.deadline,
      );
      if (!echoes(answer, sent)) throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${this.build}) answered the batch's reference request in an unexpected form.`);
      for (const p of pending) p.resolve(answer[sent.indexOf(p.variant)]);
    } catch (err) {
      for (const p of pending) p.reject(err);
    }
  }
}

/** Whether `answer` has one item per sent item, in order, each echoing what was sent. */
export function echoes(answer: unknown, sent: readonly string[]): answer is unknown[] {
  return Array.isArray(answer) && answer.length === sent.length && answer.every((a, i) => text(record(a)['originalVariantQuery']) === sent[i]);
}
