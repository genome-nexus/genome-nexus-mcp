// annotate_variants_batch (spec A10–A14, E7) on recorded upstream responses (re-record: npm run fixtures:record),
// plus fakes for chunking, concurrency, the time budget and the wrong-build stop, which no recording shows.
import { describe, expect, it, vi } from 'vitest';
import { annotateBatch, CHUNK_SIZE, summarizeBatch, type BatchArgs } from '../src/batch.js';
import { BatchReferences } from '../src/batchreference.js';
import { batchReference, LateReference } from '../src/numbering.js';
import { GenomeNexusClient, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { logUnexpectedAsJson } from '../src/log.js';
import { replayFetch } from './support/replay.js';

function batch(args: BatchArgs, env: Record<string, string> = {}, fetch: FetchLike = replayFetch(), cancelled?: AbortSignal) {
  const config = loadConfig(env);
  return annotateBatch(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, cancelled);
}

/** The fetch, with every URL it was asked for. */
function logged(fetch: FetchLike): { fetch: FetchLike; calls: { method: string; url: string; body: unknown }[] } {
  const calls: { method: string; url: string; body: unknown }[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ method: init.method ?? 'GET', url, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
      return fetch(url, init);
    },
  };
}

/**
 * Runs `run` on a fake clock: setTimeout, Date and AbortSignal.timeout (which vitest's fake timers don't drive), so
 * A8's and A13's timings are exact. The clock moves in 10 ms steps until `run` settles, for at most a minute.
 */
async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms);
    return c.signal;
  });
  try {
    let settled = false;
    const result = run().finally(() => (settled = true));
    for (let ms = 0; !settled && ms < 60_000; ms += 10) await vi.advanceTimersByTimeAsync(10);
    if (!settled) throw new Error('still running after a minute on the fake clock');
    return await result;
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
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

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const noUpstream: FetchLike = () => Promise.reject(new Error('called upstream'));
const MISMATCH = (hgvsg: string) => `Reference allele extracted from ${hgvsg.split(':')[0]}:1-1 (G) does not match given reference allele`;

/** One genomic annotation, for a fake: BRAF p.V600E on ENST1 at the given HGVS-g. */
const annotated = (hgvsg: string) => ({
  originalVariantQuery: hgvsg,
  variant: hgvsg,
  hgvsg,
  successfully_annotated: true,
  annotation_summary: {
    genomicLocation: { chromosome: '7', start: 1, end: 1, referenceAllele: 'A', variantAllele: 'T' },
    transcriptConsequenceSummary: { transcriptId: 'ENST1', hugoGeneSymbol: 'BRAF', hgvsp: 'p.Val600Glu', hgvspShort: 'p.V600E', consequenceTerms: 'missense_variant' },
  },
});

/**
 * A fake upstream for genomic HGVS: a batch item `ok(n)` annotates, any other fails with "Error from VEP for:"; a
 * single GET answers from `single`, a reference mismatch by default.
 */
function fake(single: (hgvsg: string) => unknown = (v) => ({ successfully_annotated: false, errorMessage: MISMATCH(v) })): FetchLike {
  return (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/version') return Promise.resolve(json({}));
    if (init.method === 'POST' && u.pathname === '/annotation') {
      const items = JSON.parse(String(init.body)) as string[];
      return Promise.resolve(
        json(items.map((v) => (v.endsWith('A>T') ? annotated(v) : { originalVariantQuery: v, variant: v, successfully_annotated: false, errorMessage: `Error from VEP for: ${v}` }))),
      );
    }
    return Promise.resolve(json(single(decodeURIComponent(u.pathname.replace('/annotation/', '')))));
  };
}

describe('annotate_variants_batch on recorded responses', () => {
  it('returns one row per input, in order, mixing input formats, valid and invalid items, with no request to the other build (A11, A12, B6, E7, F24)', async () => {
    const { fetch, calls } = logged(replayFetch());
    const r = await batch(
      {
        variants: ['7:g.140453136A>T', 'not a variant', '12,25398284,25398284,C,T', 'BRAF V600E', '7:g.140453136C>T', '7,55242465,55242479,GGAATTAAGAGAAGC,-'],
        genome_build: 'GRCh37',
        include: ['population_frequency'],
      },
      {},
      fetch,
    );
    expect(r.rows.map((row) => [row.index, row.input, row.status, row.error?.code ?? null, row.annotation?.transcript.protein_change ?? null])).toEqual([
      [0, '7:g.140453136A>T', 'annotated', null, 'p.V600E'],
      [1, 'not a variant', 'error', 'INVALID_INPUT', null],
      [2, '12,25398284,25398284,C,T', 'annotated', null, 'p.G12D'],
      [3, 'BRAF V600E', 'annotated', null, 'p.V600E'],
      [4, '7:g.140453136C>T', 'error', 'REF_MISMATCH', null],
      [5, '7,55242465,55242479,GGAATTAAGAGAAGC,-', 'annotated', null, 'p.E746_A750del'],
    ]);
    // E7: the batch's "Error from VEP for:" gave no cause, so the item was annotated alone, which did.
    expect(r.rows[4]?.error?.message).toBe("The reference allele of 7:g.140453136C>T doesn't match GRCh37. Check the variant and the build. The server doesn't switch builds by itself.");
    expect(r.rows[4]?.error?.upstream_text).toMatch(/Reference allele extracted from 7:140453136-140453136 \(A\) does not match/);
    expect(r.rows[0]).toMatchObject({ transcript_id: 'ENST00000288602', error: null });
    expect(r.rows[0]?.annotation).not.toHaveProperty('provenance');
    expect(r.rows[0]?.annotation?.enrichments?.population_frequency).toBeDefined();
    expect(r.rows[1]).toMatchObject({ annotation: null, transcript_id: null, data_sources: [] });
    expect(r.warnings).toEqual([]);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, upstream_host: 'www.genomenexus.org', isoform_source: 'mskcc', data_notes: [] });
    expect(r.provenance.genome_nexus_version).not.toBeNull();
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl VEP', 'SIFT', 'PolyPhen-2', 'AlphaMissense', 'gnomAD, through MyVariant.info']);
    // A12: genomic HGVS in one batch request, chromosome/start/end/ref/alt in another, the gene change alone; then
    // A8's one reference request for every annotated row, by HGVS-g in row order, each once.
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => [new URL(c.url).pathname, new URL(c.url).searchParams.get('isoformOverrideSource'), c.body])).toEqual([
      ['/annotation', 'mskcc', ['7:g.140453136A>T', '7:g.140453136C>T']],
      [
        '/annotation/genomic',
        'mskcc',
        [
          { chromosome: '12', start: 25398284, end: 25398284, referenceAllele: 'C', variantAllele: 'T' },
          { chromosome: '7', start: 55242465, end: 55242479, referenceAllele: 'GGAATTAAGAGAAGC', variantAllele: '-' },
        ],
      ],
      ['/annotation', 'uniprot', ['7:g.140453136A>T', '12:g.25398284C>T', '7:g.55242465_55242479del']],
    ]);
    // On GRCh37 the uniprot transcripts give the same changes, so no A8 warning.
    expect(r.rows.flatMap((row) => row.annotation?.warnings ?? [])).toEqual([]);
    // Single genomic requests: E7's re-query, and I5's check of the gene row's genomic HGVS.
    const singles = calls.map((c) => [c.method, decodeURIComponent(new URL(c.url).pathname)]).filter(([m, p]) => m === 'GET' && p?.startsWith('/annotation/7:g.'));
    expect(singles.map(([, p]) => p).sort()).toEqual(['/annotation/7:g.140453136A>T', '/annotation/7:g.140453136C>T']);
    expect(calls.every((c) => new URL(c.url).host === 'www.genomenexus.org')).toBe(true);
  });

  it('annotates on GRCh38 with the mskcc transcript and gives its data notes once (A12, B5, B8)', async () => {
    const { fetch, calls } = logged(replayFetch());
    const r = await batch({ variants: ['7:g.140753336A>T', 'BRAF V600E'], genome_build: 'GRCh38' }, {}, fetch);
    expect(calls.filter((c) => c.method === 'POST').map((c) => [new URL(c.url).searchParams.get('isoformOverrideSource'), c.body])).toEqual([
      ['mskcc', ['7:g.140753336A>T']],
      ['uniprot', ['7:g.140753336A>T']],
    ]);
    expect(r.rows.map((row) => [row.status, row.transcript_id, row.annotation?.transcript.protein_change])).toEqual([
      ['annotated', 'ENST00000646891', 'p.V600E'],
      ['annotated', 'ENST00000646891', 'p.V600E'],
    ]);
    expect(r.provenance).toMatchObject({ build: 'GRCh38', upstream_host: 'grch38.genomenexus.org', isoform_source: 'mskcc' });
    expect(r.provenance.data_notes).toHaveLength(2);
    expect(summarizeBatch(r).split('\n')).toEqual([
      '2 variants on GRCh38 (mskcc isoforms): 2 annotated, 0 needs_disambiguation, 0 error.',
      '0. 7:g.140753336A>T: BRAF p.V600E, missense_variant, on ENST00000646891 (1 warnings).',
      '1. BRAF V600E: BRAF p.V600E, missense_variant, on ENST00000646891 (2 warnings).',
    ]);
    // A8, from one reference request for both rows (one HGVS-g, sent once: GRCh38 answers a repeated item once).
    const numbering = 'Protein numbering differs between isoforms: p.V600E on ENST00000646891 (mskcc) is p.V640E on ENST00000288602 (uniprot). Use the protein change that matches the transcript your source uses.';
    expect(r.rows.map((row) => row.annotation?.warnings.at(-1))).toEqual([numbering, numbering]);
    // F18: the gene row's genomic HGVS came from complemented alleles.
    expect(r.rows[1]?.annotation?.warnings[0]).toMatch(/^Upstream gave the alleles of BRAF p\.V600E on the transcript strand/);
  });

  it("checks a row with no genomic HGVS by the variant it was annotated by, as annotate_variant does (A8, I5a)", async () => {
    const { fetch, calls } = logged(replayFetch());
    const r = await batch({ variants: ['BRAF c.1799_1800delinsAA'], genome_build: 'GRCh38' }, {}, fetch);
    expect(r.rows[0]?.annotation?.variant.hgvsg).toBeNull();
    expect(calls.filter((c) => c.method === 'POST').map((c) => [new URL(c.url).pathname, new URL(c.url).searchParams.get('isoformOverrideSource'), c.body])).toEqual([
      ['/annotation', 'uniprot', ['ENST00000646891:c.1799_1800delinsAA']],
    ]);
    expect(r.rows[0]?.annotation?.warnings).toContain(
      'Protein numbering differs between isoforms: p.V600E on ENST00000646891 (mskcc) is p.V640E on ENST00000288602 (uniprot). Use the protein change that matches the transcript your source uses.',
    );
  });
});

describe('annotate_variants_batch limits and errors', () => {
  it('returns INVALID_INPUT stating the limit for an empty or too long list, without calling upstream (A10)', async () => {
    const cases: [string[], Record<string, string>, number][] = [
      [[], {}, 200],
      [Array.from({ length: 201 }, () => '7:g.140453136A>T'), {}, 200],
      [['a', 'b', 'c'], { GENOME_NEXUS_BATCH_MAX: '2' }, 2],
    ];
    for (const [variants, env, limit] of cases) {
      const e = await failure(batch({ variants, genome_build: 'GRCh37' }, env, noUpstream));
      expect(e.code).toBe('INVALID_INPUT');
      expect(e.message).toBe(`variants must list 1 to ${limit} variants; it has ${variants.length}. Split a longer list into several calls.`);
    }
  });

  it('returns BUILD_UNAVAILABLE for a turned-off build, without calling upstream (B9)', async () => {
    const e = await failure(batch({ variants: ['BRAF V600E'], genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream));
    expect([e.code, e.details.build, e.details.buildDefaulted]).toEqual(['BUILD_UNAVAILABLE', 'GRCh38', false]);
  });

  it('fails coordinate rows without a build, alone, and annotates the rest on the default build (A11, B2)', async () => {
    const { fetch, calls } = logged(fake());
    const r = await batch({ variants: ['7:g.140453136A>T', 'rs113488022', 'NOTAGENE V600E'] }, {}, (url, init) =>
      new URL(url).pathname.startsWith('/ensembl/canonical-transcript/') ? Promise.resolve(new Response('', { status: 404 })) : fetch(url, init),
    );
    expect(r.rows.map((row) => row.error?.code)).toEqual(['INVALID_INPUT', 'INVALID_INPUT', expect.any(String)]);
    expect(r.rows[0]?.error?.message).toMatch(/^genome_build is required/);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('calls no one when every row fails before going upstream (B2)', async () => {
    const { fetch, calls } = logged(noUpstream);
    const r = await batch({ variants: ['7:g.140453136A>T', 'not a variant'] }, {}, fetch);
    expect(calls).toEqual([]);
    expect(r.rows.map((row) => row.error?.code)).toEqual(['INVALID_INPUT', 'INVALID_INPUT']);
    expect(r.provenance.genome_nexus_version).toBeNull();
  });

  it('annotates a repeated item alone once, counting it once toward the wrong-build warning (E7)', async () => {
    const { fetch, calls } = logged(fake());
    const r = await batch({ variants: ['7:g.1C>T', '7:g.1C>T', '7:g.1C>T', '7:g.2C>T'], genome_build: 'GRCh37' }, {}, fetch);
    expect(r.rows.map((row) => [row.index, row.input, row.error?.code])).toEqual([
      [0, '7:g.1C>T', 'REF_MISMATCH'],
      [1, '7:g.1C>T', 'REF_MISMATCH'],
      [2, '7:g.1C>T', 'REF_MISMATCH'],
      [3, '7:g.2C>T', 'REF_MISMATCH'],
    ]);
    const singles = calls.filter((c) => c.method === 'GET' && decodeURIComponent(new URL(c.url).pathname).startsWith('/annotation/7:g.'));
    expect(singles.map((c) => decodeURIComponent(new URL(c.url).pathname))).toEqual(['/annotation/7:g.1C>T', '/annotation/7:g.2C>T']);
    expect(r.warnings).toEqual([]);
  });

  it('sends a repeated item once and gives its answer to every row, as GRCh38 answers it once (A11, A12)', async () => {
    const { fetch, calls } = logged((url, init) => {
      if (init.method !== 'POST') return fake()(url, init);
      const items = [...new Set(JSON.parse(String(init.body)) as string[])];
      return Promise.resolve(json(items.map((v) => annotated(v))));
    });
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T', '7:g.1A>T'], genome_build: 'GRCh38' }, {}, fetch);
    expect(r.rows.map((row) => [row.status, row.annotation?.variant.hgvsg])).toEqual([
      ['annotated', '7:g.1A>T'],
      ['annotated', '7:g.2A>T'],
      ['annotated', '7:g.1A>T'],
    ]);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      ['7:g.1A>T', '7:g.2A>T'],
      ['7:g.1A>T', '7:g.2A>T'],
    ]);
  });

  it(`sends genomic HGVS in chunks of ${CHUNK_SIZE}, with at most the configured number of requests in flight (A12)`, async () => {
    let inFlight = 0;
    let most = 0;
    const sizes: [string | null, number][] = [];
    const slow: FetchLike = async (url, init) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (init.method === 'POST') sizes.push([new URL(url).searchParams.get('isoformOverrideSource'), (JSON.parse(String(init.body)) as unknown[]).length]);
      return fake()(url, init);
    };
    const variants = Array.from({ length: 60 }, (_, i) => `7:g.${140453000 + i}A>T`);
    const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '2' }, slow);
    // The batch requests in chunks, then A8's one reference request for every row.
    expect(sizes.filter(([source]) => source === 'mskcc').map(([, n]) => n).sort((a, b) => b - a)).toEqual([25, 25, 10]);
    expect(sizes.filter(([source]) => source === 'uniprot').map(([, n]) => n)).toEqual([60]);
    expect(most).toBe(2);
    expect(r.rows.map((row) => row.input)).toEqual(variants);
    expect(r.rows.every((row) => row.status === 'annotated')).toBe(true);
  });

  it('returns finished rows and marks the rest UPSTREAM_TIMEOUT when the budget runs out (A13)', async () => {
    const hang: FetchLike = (url, init) => {
      if (decodeURIComponent(url).includes('ENSP1')) {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      if (new URL(url).pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(json({ transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['BRAF'] }));
      return fake()(url, init);
    };
    const r = await batch({ variants: ['7:g.140453136A>T', 'BRAF V600E'], genome_build: 'GRCh37' }, { GENOME_NEXUS_BATCH_TIMEOUT_MS: '200' }, hang);
    expect(r.rows.map((row) => [row.status, row.error?.code ?? null])).toEqual([
      ['annotated', null],
      ['error', 'UPSTREAM_TIMEOUT'],
    ]);
    expect(r.rows[1]?.error?.message).toBe("The batch's time budget of 0.2 s ran out before this variant was annotated. Annotate it again, or send fewer variants per call.");
  });

  it('marks every row of a chunk UPSTREAM_ERROR when upstream answers it in an unexpected form (A11)', async () => {
    const short: FetchLike = (url, init) => (init.method === 'POST' ? Promise.resolve(json([annotated('7:g.1A>T')])) : fake()(url, init));
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T', 'rs1'], genome_build: 'GRCh37' }, {}, (url, init) =>
      url.includes('dbsnp') ? Promise.resolve(json({ successfully_annotated: false })) : short(url, init),
    );
    expect(r.rows.slice(0, 2).map((row) => [row.error?.code, row.error?.message])).toEqual([
      ['UPSTREAM_ERROR', 'Genome Nexus (GRCh37) answered a batch request in an unexpected form, so its variants weren\'t annotated. Try again later.'],
      ['UPSTREAM_ERROR', 'Genome Nexus (GRCh37) answered a batch request in an unexpected form, so its variants weren\'t annotated. Try again later.'],
    ]);
    expect(r.rows[2]?.status).toBe('error');
  });

  it('marks a chunk UPSTREAM_ERROR when upstream echoes its items in another order (A11)', async () => {
    const swapped: FetchLike = (url, init) => (init.method === 'POST' ? Promise.resolve(json([annotated('7:g.2A>T'), annotated('7:g.1A>T')])) : fake()(url, init));
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T'], genome_build: 'GRCh37' }, {}, swapped);
    expect(r.rows.map((row) => row.error?.code)).toEqual(['UPSTREAM_ERROR', 'UPSTREAM_ERROR']);
  });

  it('stops waiting when the client cancels the call (A13)', async () => {
    const hang: FetchLike = (url, init) =>
      init.method === 'POST' ? new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))) : fake()(url, init);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 20);
    const r = await batch({ variants: ['7:g.1A>T'], genome_build: 'GRCh37' }, {}, hang, cancel.signal);
    expect(r.rows[0]?.error).toMatchObject({ code: 'UPSTREAM_TIMEOUT', message: 'The call was cancelled before this variant was annotated.' });
  });

  it('maps a batch item with a known message without annotating it alone (E7)', async () => {
    const known: FetchLike = (url, init) =>
      init.method === 'POST'
        ? Promise.resolve(json([{ originalVariantQuery: '7:g.1C>T', successfully_annotated: false, errorMessage: MISMATCH('7:g.1C>T') }]))
        : fake()(url, init);
    const { fetch, calls } = logged(known);
    const r = await batch({ variants: ['7:g.1C>T'], genome_build: 'GRCh37' }, {}, fetch);
    expect(r.rows[0]?.error?.code).toBe('REF_MISMATCH');
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).sort()).toEqual(['GET /version', 'POST /annotation']);
  });

  it('annotates alone an item the batch failed without a cause, and maps that result (E7, F24)', async () => {
    const r = await batch({ variants: ['7:g.1C>T', '7:g.2G>C'], genome_build: 'GRCh37' }, {}, fake((v) => (v === '7:g.2G>C' ? annotated(v) : { successfully_annotated: false, errorMessage: 'Something else' })));
    expect(r.rows.map((row) => [row.status, row.error?.code ?? null, row.error?.upstream_text ?? null])).toEqual([
      ['error', 'UPSTREAM_ERROR', 'Something else'],
      ['annotated', null, null],
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('starts no more single annotations after three give REF_MISMATCH, and warns that the batch may be on the wrong build (E7, B6)', async () => {
    const { fetch, calls } = logged(fake());
    const variants = Array.from({ length: 6 }, (_, i) => `7:g.${i + 1}C>T`);
    const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '1' }, fetch);
    expect(r.rows.map((row) => row.error?.code)).toEqual(['REF_MISMATCH', 'REF_MISMATCH', 'REF_MISMATCH', 'UPSTREAM_ERROR', 'UPSTREAM_ERROR', 'UPSTREAM_ERROR']);
    expect(r.rows[3]?.error).toEqual({
      code: 'UPSTREAM_ERROR',
      message: "Genome Nexus (GRCh37) could not annotate 7:g.4C>T, and it wasn't annotated alone to find out why.",
      upstream_text: 'Error from VEP for: 7:g.4C>T',
    });
    expect(calls.filter((c) => c.method === 'GET' && c.url.includes('/annotation/')).map((c) => decodeURIComponent(new URL(c.url).pathname))).toEqual([
      '/annotation/7:g.1C>T',
      '/annotation/7:g.2C>T',
      '/annotation/7:g.3C>T',
    ]);
    expect(r.warnings).toEqual([
      '3 variants of this batch gave REF_MISMATCH when annotated alone, so the batch may be on the wrong build: is it GRCh38? 3 more that upstream failed without a cause weren\'t annotated alone. The server doesn\'t switch builds by itself.',
    ]);
    // B6: no row checks the other build.
    expect(calls.every((c) => new URL(c.url).host === 'www.genomenexus.org')).toBe(true);
  });

  it('keeps the results of single annotations already in flight when the third REF_MISMATCH comes (E7)', async () => {
    const variants = Array.from({ length: 8 }, (_, i) => `7:g.${i + 1}C>T`);
    // Items 1-3 answer at 20, 40 and 60 ms, the rest at 200 ms: 5 and 6 start when 1 and 2 answer, and are in flight
    // when 3 gives the third REF_MISMATCH, so 7 and 8 are not started.
    const timed: FetchLike = (url, init) => {
      if (init.method === 'POST' || new URL(url).pathname === '/version') return fake()(url, init);
      const n = Number(/g\.(\d+)C/.exec(decodeURIComponent(url))?.[1]);
      return new Promise((resolve) => setTimeout(resolve, n <= 3 ? n * 20 : 200)).then(() => fake()(url, init));
    };
    const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '4' }, timed);
    expect(r.rows.map((row) => row.error?.code)).toEqual([...Array<string>(6).fill('REF_MISMATCH'), 'UPSTREAM_ERROR', 'UPSTREAM_ERROR']);
    expect(r.warnings).toEqual([
      "6 variants of this batch gave REF_MISMATCH when annotated alone, so the batch may be on the wrong build: is it GRCh38? 2 more that upstream failed without a cause weren't annotated alone. The server doesn't switch builds by itself.",
    ]);
  });

  it('starts single annotations as each chunk answers, before a slower chunk does, within the concurrency limit (E7, A12)', async () => {
    // Chunk 1 fails 7:g.1C>T without a cause; chunk 2 (7:g.100A>T) answers only once that item's single
    // annotation has started, or after 300 ms.
    const events: string[] = [];
    let started = () => {};
    const single = new Promise<void>((resolve) => (started = resolve));
    let inFlight = 0;
    let most = 0;
    const slow: FetchLike = async (url, init) => {
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        if (init.method === 'GET' && decodeURIComponent(url).includes('/annotation/7:g.1C>T')) {
          events.push('single started');
          started();
        }
        if (init.method === 'POST' && String(init.body) === '["7:g.100A>T"]') {
          await Promise.race([single, new Promise((resolve) => setTimeout(resolve, 300))]);
          events.push('chunk 2 answered');
        }
        return await fake()(url, init);
      } finally {
        inFlight--;
      }
    };
    const variants = ['7:g.1C>T', ...Array.from({ length: CHUNK_SIZE - 1 }, (_, i) => `7:g.${i + 2}A>T`), '7:g.100A>T'];
    const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '2' }, slow);
    expect(events).toEqual(['single started', 'chunk 2 answered']);
    expect(most).toBe(2);
    expect(r.rows.map((row) => row.error?.code ?? row.status)).toEqual(['REF_MISMATCH', ...Array<string>(CHUNK_SIZE).fill('annotated')]);
  });

  it('annotates an item repeated in two chunks alone once, and fails its copy when the limit stopped it before or after the copy came (E7)', async () => {
    // 7:g.1C>T is last in chunk 1 and alone in chunk 2, which answers once `open` says so, given the single
    // annotations started and answered so far, and the batch has read those answers.
    const variants = (first: string[]) => [...Array.from({ length: CHUNK_SIZE - first.length }, (_, i) => `7:g.${i + 50}A>T`), ...first, '7:g.1C>T'];
    const gated = (open: (started: string[], answered: string[]) => boolean): FetchLike => {
      const started: string[] = [];
      const answered: string[] = [];
      let wake = (): void => {};
      return async (url, init) => {
        const single = init.method === 'GET' && url.includes('/annotation/7') ? decodeURIComponent(new URL(url).pathname) : null;
        if (single !== null) {
          started.push(single);
          wake();
        }
        if (init.method === 'POST' && String(init.body) === '["7:g.1C>T"]') {
          while (!open(started, answered)) await new Promise<void>((resolve) => (wake = resolve));
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const res = await fake()(url, init);
        if (single !== null) {
          answered.push(single);
          wake();
        }
        return res;
      };
    };
    const singles = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === 'GET' && c.url.includes('/annotation/7')).map((c) => decodeURIComponent(new URL(c.url).pathname));
    // Chunk 2 answers once 7:g.1C>T's single annotation has started: the copy gets its row.
    let { fetch, calls } = logged(gated((started) => started.includes('/annotation/7:g.1C>T')));
    let r = await batch({ variants: variants(['7:g.1C>T']), genome_build: 'GRCh37' }, {}, fetch);
    expect([r.rows[CHUNK_SIZE - 1]?.error?.code, r.rows[CHUNK_SIZE]?.error?.code, r.rows[CHUNK_SIZE]?.index, r.rows[CHUNK_SIZE]?.input]).toEqual(['REF_MISMATCH', 'REF_MISMATCH', CHUNK_SIZE, '7:g.1C>T']);
    expect(singles(calls)).toEqual(['/annotation/7:g.1C>T']);
    const unchecked = {
      code: 'UPSTREAM_ERROR',
      message: "Genome Nexus (GRCh37) could not annotate 7:g.1C>T, and it wasn't annotated alone to find out why.",
      upstream_text: 'Error from VEP for: 7:g.1C>T',
    };
    // Three REF_MISMATCH stop the single annotations before 7:g.1C>T starts. With one request in flight, chunk 2
    // holds the slot until it answers, so the copy comes before any single starts; with two, chunk 2 answers once
    // four singles have answered, after the stop.
    for (const [concurrency, first, open] of [
      ['1', ['7:g.2C>T', '7:g.3C>T', '7:g.4C>T', '7:g.1C>T'], (started: string[]) => (expect(started).toEqual([]), true)],
      ['2', ['7:g.2C>T', '7:g.3C>T', '7:g.4C>T', '7:g.5C>T', '7:g.6C>T', '7:g.1C>T'], (_: string[], answered: string[]) => answered.length === 4],
    ] as const) {
      ({ fetch, calls } = logged(gated(open)));
      r = await batch({ variants: variants([...first]), genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: concurrency }, fetch);
      expect(r.rows[CHUNK_SIZE - 1]?.error).toEqual(unchecked);
      expect(r.rows[CHUNK_SIZE]?.error).toEqual(unchecked);
      expect(singles(calls)).toEqual(first.slice(0, concurrency === '1' ? 3 : 4).map((v) => `/annotation/${v}`));
      expect(r.warnings[0]).toMatch(/^\d variants of this batch gave REF_MISMATCH/);
    }
  });

  it('warns when three single annotations give REF_MISMATCH with none left over, and not for two (E7)', async () => {
    for (const [n, warned] of [
      [2, false],
      [3, true],
      [4, true],
    ] as const) {
      const variants = Array.from({ length: n }, (_, i) => `7:g.${i + 1}C>T`);
      const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '4' }, fake());
      expect(r.rows.every((row) => row.error?.code === 'REF_MISMATCH')).toBe(true);
      expect(r.warnings).toEqual(
        warned ? [`${n} variants of this batch gave REF_MISMATCH when annotated alone, so the batch may be on the wrong build: is it GRCh38? The server doesn't switch builds by itself.`] : [],
      );
    }
  });

});

/**
 * A fake upstream for A8: the main batch annotates every item as p.V600E on ENST1 (mskcc); the reference request
 * (uniprot) answers from `reference`, as p.V640E on ENST2 by default. Gene G's change resolves through ENSP1.
 */
function a8Fake(reference: (items: string[], init: RequestInit) => Promise<Response> = (items) => Promise.resolve(json(items.map((v) => uniprot(v))))): FetchLike {
  return (url, init) => {
    const u = new URL(url);
    if (init.method === 'POST' && u.searchParams.get('isoformOverrideSource') === 'uniprot') return reference(JSON.parse(String(init.body)) as string[], init);
    if (u.pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(json({ transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['BRAF'] }));
    if (decodeURIComponent(u.pathname).startsWith('/annotation/ENSP1:')) {
      // A gene change: no HGVS-g from upstream (F16); I5 builds 7:g.9A>T and verifies it.
      return Promise.resolve(json({ ...annotated('x'), hgvsg: null, annotation_summary: { ...annotated('x').annotation_summary, genomicLocation: { chromosome: '7', start: 9, end: 9, referenceAllele: 'A', variantAllele: 'T' } } }));
    }
    return fake((v) => annotated(v))(url, init);
  };
}
const uniprot = (v: string) => ({
  ...annotated(v),
  annotation_summary: { ...annotated(v).annotation_summary, transcriptConsequenceSummary: { transcriptId: 'ENST2', hugoGeneSymbol: 'BRAF', hgvsp: 'p.Val640Glu', hgvspShort: 'p.V640E' } },
});
const NUMBERING = 'Protein numbering differs between isoforms: p.V600E on ENST1 (mskcc) is p.V640E on ENST2 (uniprot). Use the protein change that matches the transcript your source uses.';

describe('annotate_variants_batch protein numbering (A8)', () => {
  it('checks every row against one reference request, by HGVS-g, for batch and single rows alike', async () => {
    const { fetch, calls } = logged(a8Fake());
    const r = await batch({ variants: ['7:g.1A>T', 'BRAF V600E', '7:g.2A>T'], genome_build: 'GRCh37' }, {}, fetch);
    expect(r.rows.map((row) => row.annotation?.warnings.at(-1))).toEqual([NUMBERING, NUMBERING, NUMBERING]);
    const references = calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot');
    expect(references.map((c) => [c.method, new URL(c.url).pathname, c.body])).toEqual([['POST', '/annotation', ['7:g.1A>T', '7:g.9A>T', '7:g.2A>T']]]);
  });

  it('annotates the rows with a warning when the reference request fails or is too late, and never fails them (A8, A13)', async () => {
    const failing = a8Fake(() => Promise.resolve(new Response('', { status: 500 })));
    let r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T'], genome_build: 'GRCh37' }, {}, failing);
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings])).toEqual([
      ['annotated', ["Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request failed."]],
      ['annotated', ["Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request failed."]],
    ]);
    const hanging = a8Fake((_, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    r = await batch({ variants: ['7:g.1A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_BATCH_TIMEOUT_MS: '100' }, hanging);
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings])).toEqual([
      ['annotated', ["Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request didn't finish in time."]],
    ]);
  });

  it('checks a row upstream gives no HGVS-g by the variant it was annotated by (A8)', async () => {
    const { fetch, calls } = logged((url, init) =>
      init.method === 'POST' && new URL(url).searchParams.get('isoformOverrideSource') === 'mskcc'
        ? Promise.resolve(json((JSON.parse(String(init.body)) as string[]).map((v) => ({ ...annotated(v), hgvsg: null }))))
        : a8Fake()(url, init),
    );
    const r = await batch({ variants: ['7:g.1A>T'], genome_build: 'GRCh37' }, {}, fetch);
    expect(r.rows.map((row) => row.annotation?.warnings)).toEqual([[NUMBERING]]);
    expect(calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot').map((c) => c.body)).toEqual([['7:g.1A>T']]);
  });

  it('marks a row unchecked, with no reference request, when it has no variant to look the reference up by (A8)', async () => {
    let asked = false;
    const ids = { transcriptId: 'ENST1', proteinChange: 'p.V600E', gene: 'BRAF' };
    const fetchReference = () => {
      asked = true;
      return Promise.resolve({});
    };
    expect(await batchReference(fetchReference, ids, null, 'mskcc')).toEqual({
      note: "Protein numbering wasn't checked against the uniprot transcript (upstream's default): the variant has no genomic HGVS to look it up by.",
      other: null,
    });
    expect(await batchReference(fetchReference, { ...ids, proteinChange: null }, null, 'uniprot')).toEqual({ note: null, other: null });
    expect(asked).toBe(false);
  });

  it('marks the rows unchecked when the reference answer comes in an unexpected form (A8)', async () => {
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T'], genome_build: 'GRCh37' }, {}, a8Fake(() => Promise.resolve(json([uniprot('7:g.2A>T')]))));
    expect(r.rows.map((row) => row.annotation?.warnings[0])).toEqual([
      "Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request failed.",
      "Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request failed.",
    ]);
  });

  it('checks rows annotated alone after the batch failed them, in the same one reference request (A8, E7)', async () => {
    const { fetch, calls } = logged((url, init) =>
      init.method === 'POST' && new URL(url).searchParams.get('isoformOverrideSource') === 'mskcc'
        ? Promise.resolve(json((JSON.parse(String(init.body)) as string[]).map((v) => ({ originalVariantQuery: v, successfully_annotated: false, errorMessage: `Error from VEP for: ${v}` }))))
        : a8Fake()(url, init),
    );
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T', '7:g.3A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '1' }, fetch);
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual([
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
    ]);
    expect(calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot').map((c) => c.body)).toEqual([['7:g.1A>T', '7:g.2A>T', '7:g.3A>T']]);
  });

  it('gives a repeated item annotated alone its A8 check on every row, without waiting for the copies (A8, E7)', async () => {
    const { fetch, calls } = logged((url, init) =>
      init.method === 'POST' && new URL(url).searchParams.get('isoformOverrideSource') === 'mskcc'
        ? Promise.resolve(json((JSON.parse(String(init.body)) as string[]).map((v) => ({ originalVariantQuery: v, successfully_annotated: false, errorMessage: `Error from VEP for: ${v}` }))))
        : a8Fake()(url, init),
    );
    const r = await batch({ variants: ['7:g.1A>T', '7:g.1A>T'], genome_build: 'GRCh37' }, {}, fetch);
    expect(r.rows.map((row) => [row.index, row.status, row.annotation?.warnings.at(-1)])).toEqual([
      [0, 'annotated', NUMBERING],
      [1, 'annotated', NUMBERING],
    ]);
    expect(calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot').map((c) => c.body)).toEqual([['7:g.1A>T']]);
  });

  it("takes A5's mskcc summary from the batch's reference request, with no single request per row (A5, A8, A12)", async () => {
    const none = (v: string) => ({ ...annotated(v), hotspots: { annotation: [] } });
    const { fetch, calls } = logged((url, init) => {
      const u = new URL(url);
      if (init.method === 'POST') return Promise.resolve(json((JSON.parse(String(init.body)) as string[]).map((v) => none(v))));
      if (u.pathname === '/version') return Promise.resolve(json({}));
      return Promise.resolve(json([]));
    });
    const r = await batch({ variants: ['7:g.1A>T', '7:g.2A>T'], genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(r.rows.map((row) => [row.status, row.error])).toEqual([
      ['annotated', null],
      ['annotated', null],
    ]);
    // Annotation requests only: A5 also posts each row's selected transcript for its hotspots.
    expect(calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname.startsWith('/annotation')).map((c) => [new URL(c.url).searchParams.get('isoformOverrideSource'), c.body])).toEqual([
      ['uniprot', ['7:g.1A>T', '7:g.2A>T']],
      ['mskcc', ['7:g.1A>T', '7:g.2A>T']],
    ]);
    expect(calls.filter((c) => c.method === 'GET' && decodeURIComponent(new URL(c.url).pathname).startsWith('/annotation/7:g.'))).toEqual([]);
  });

  // A8's timings, on a fake clock: GENOME_NEXUS_TIMEOUT_MS is 1 s, both the quiet period and each attempt's timeout
  // (E5). A gene row (BRAF V600E) takes three requests (canonical transcript, ENSP1, I5's check of the HGVS-g it
  // built) before it asks; the genomic rows ask once their chunk answers. `delay` gives each request's answer time
  // (by path, attempt and, for a POST, isoform source), or 'hang' until it's aborted; `events` gets the fake time of each delayed answer, and of
  // each chunk and reference request as it's sent.
  const timed = (delay: (path: string, n: number, post: string | null) => number | 'hang', events: string[]): FetchLike => {
    const inner = a8Fake();
    const start = Date.now();
    const attempts = new Map<string, number>();
    return async (url, init) => {
      const u = new URL(url);
      const p = decodeURIComponent(u.pathname);
      const n = (attempts.get(p) ?? 0) + 1;
      attempts.set(p, n);
      if (u.searchParams.get('isoformOverrideSource') === 'uniprot') events.push(`${Date.now() - start} reference request ${String(init.body)}`);
      else if (init.method === 'POST') events.push(`${Date.now() - start} chunk ${String(init.body)}`);
      const ms = p === '/version' ? 0 : delay(p, n, init.method === 'POST' ? u.searchParams.get('isoformOverrideSource') : null);
      if (ms !== 0) {
        await new Promise((resolve, reject) => {
          const timer = ms === 'hang' ? undefined : setTimeout(resolve, ms);
          init.signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))));
        });
        events.push(`${Date.now() - start} ${p} answered`);
      }
      return inner(url, init);
    };
  };
  const gene = (p: string) => p.startsWith('/ensembl/canonical-transcript/') || p.startsWith('/annotation/ENSP1:') || p === '/annotation/7:g.9A>T';
  const LATE = "Protein numbering wasn't checked against the uniprot transcript (upstream's default): the batch stopped waiting for this variant's reference before it finished.";

  it('sends the reference request for the ready rows once no row has asked and no attempt of a row has ended other than by timing out for GENOME_NEXUS_TIMEOUT_MS, so a hung row leaves the others checked (A8, A13)', async () => {
    // The gene row's first request hangs; its timed-out attempt isn't progress. The budget, 1.5 s, ends before E5's retry would.
    const events: string[] = [];
    const r = await onFakeClock(() =>
      batch({ variants: ['7:g.1A>T', 'BRAF V600E', '7:g.2A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000', GENOME_NEXUS_BATCH_TIMEOUT_MS: '1500' }, timed((p) => (gene(p) ? 'hang' : 0), events)),
    );
    expect(r.rows.map((row) => [row.status, row.error?.code ?? null, row.annotation?.warnings.at(-1) ?? null])).toEqual([
      ['annotated', null, NUMBERING],
      ['error', 'UPSTREAM_TIMEOUT', null],
      ['annotated', null, NUMBERING],
    ]);
    expect(events).toEqual(['0 chunk ["7:g.1A>T","7:g.2A>T"]', '1000 reference request ["7:g.1A>T","7:g.2A>T"]']);
  });

  it("keeps waiting while a row's requests keep answering, past GENOME_NEXUS_TIMEOUT_MS after the last ask, so the row stays checked (A8)", async () => {
    // Each of the gene row's three requests answers after 0.9 s: it asks 2.7 s after the genomic rows did.
    const events: string[] = [];
    const { fetch, calls } = logged(timed((p) => (gene(p) ? 900 : 0), events));
    const r = await onFakeClock(() => batch({ variants: ['7:g.1A>T', 'BRAF V600E', '7:g.2A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000' }, fetch));
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual([
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
    ]);
    expect(events).toEqual([
      '0 chunk ["7:g.1A>T","7:g.2A>T"]',
      '900 /ensembl/canonical-transcript/hgnc/BRAF answered',
      '1800 /annotation/ENSP1:p.Val600Glu answered',
      '2700 /annotation/7:g.9A>T answered',
      '2700 reference request ["7:g.1A>T","7:g.9A>T","7:g.2A>T"]',
    ]);
    expect(calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot')).toHaveLength(1);
  });

  it("counts each attempt upstream answers, so a row whose request fails with a status and then answers on E5's retry stays checked (A8, E5)", async () => {
    // The canonical-transcript lookup answers 503 after 0.9 s, and its retry answers after another 0.9 s.
    const events: string[] = [];
    const inner = timed((p) => (p.startsWith('/ensembl/canonical-transcript/') ? 900 : 0), events);
    let lookups = 0;
    const fetch: FetchLike = async (url, init) => {
      const res = await inner(url, init);
      return new URL(url).pathname.startsWith('/ensembl/canonical-transcript/') && ++lookups === 1 ? new Response('', { status: 503 }) : res;
    };
    const r = await onFakeClock(() => batch({ variants: ['7:g.1A>T', 'BRAF V600E', '7:g.2A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000' }, fetch));
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual([
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
    ]);
    expect(events).toEqual([
      '0 chunk ["7:g.1A>T","7:g.2A>T"]',
      '900 /ensembl/canonical-transcript/hgnc/BRAF answered',
      '1800 /ensembl/canonical-transcript/hgnc/BRAF answered',
      '1800 reference request ["7:g.1A>T","7:g.9A>T","7:g.2A>T"]',
    ]);
  });

  it("makes a row late when its request answers only on E5's retry, after a quiet period with no answer, and returns it unchecked (A8, E5)", async () => {
    // The canonical-transcript lookup's first attempt hangs and times out at 1 s, as the quiet period ends; its retry answers 0.1 s later.
    const events: string[] = [];
    const { fetch, calls } = logged(timed((p, n) => (p.startsWith('/ensembl/canonical-transcript/') ? (n === 1 ? 'hang' : 100) : 0), events));
    const r = await onFakeClock(() => batch({ variants: ['7:g.1A>T', 'BRAF V600E', '7:g.2A>T'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000' }, fetch));
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual([
      ['annotated', NUMBERING],
      ['annotated', LATE],
      ['annotated', NUMBERING],
    ]);
    expect(events).toEqual(['0 chunk ["7:g.1A>T","7:g.2A>T"]', '1000 reference request ["7:g.1A>T","7:g.2A>T"]', '1100 /ensembl/canonical-transcript/hgnc/BRAF answered']);
    // None for the late row.
    expect(calls.filter((c) => new URL(c.url).searchParams.get('isoformOverrideSource') === 'uniprot')).toHaveLength(1);
  });

  it("counts a chunk's answer as progress for its rows, so a row annotated alone after it stays checked (A8, E7)", async () => {
    // The gene row asks at once. The chunk answers after 0.6 s, failing its item without a cause; E7's single
    // annotation answers 0.6 s later, and the row asks 1.2 s after the gene row did.
    const events: string[] = [];
    const r = await onFakeClock(() =>
      batch({ variants: ['BRAF V600E', '7:g.1C>G'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000' }, timed((p, _n, post) => (post === 'mskcc' || p === '/annotation/7:g.1C>G' ? 600 : 0), events)),
    );
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual([
      ['annotated', NUMBERING],
      ['annotated', NUMBERING],
    ]);
    expect(events).toEqual([
      '0 chunk ["7:g.1C>G"]',
      '600 /annotation answered',
      '1200 /annotation/7:g.1C>G answered',
      '1200 reference request ["7:g.9A>T","7:g.1C>G"]',
    ]);
  });

  it('keeps rows queued under the concurrency limit checked while the queue keeps moving, though they ask more than GENOME_NEXUS_TIMEOUT_MS apart (A8, A12)', async () => {
    // One request at a time; each of the two gene rows' three requests answers after 0.4 s, so their requests take
    // turns with the chunk's: the genomic row asks 0.8 s in, the gene rows 1.2 s and 1.6 s after it.
    const events: string[] = [];
    const r = await onFakeClock(() =>
      batch({ variants: ['7:g.1A>T', 'BRAF V600E', 'BRAF V600E'], genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '1000', GENOME_NEXUS_UPSTREAM_CONCURRENCY: '1' }, timed((p) => (gene(p) ? 400 : 0), events)),
    );
    expect(r.rows.map((row) => [row.status, row.annotation?.warnings.at(-1)])).toEqual(Array.from({ length: 3 }, () => ['annotated', NUMBERING]));
    expect(events).toEqual([
      '400 /ensembl/canonical-transcript/hgnc/BRAF answered',
      '800 /ensembl/canonical-transcript/hgnc/BRAF answered',
      '800 chunk ["7:g.1A>T"]',
      '1200 /annotation/ENSP1:p.Val600Glu answered',
      '1600 /annotation/ENSP1:p.Val600Glu answered',
      '2000 /annotation/7:g.9A>T answered',
      '2400 /annotation/7:g.9A>T answered',
      '2400 reference request ["7:g.1A>T","7:g.9A>T"]',
    ]);
  });

  it("gives A5 no mskcc summary for a late row, and says why (A5, A8)", async () => {
    // uniprot selected, with hotspots: the reference request is mskcc's, and A5 compares on its summary too. The
    // gene row's first request answers only on E5's retry, after the quiet period; the cross-check's own requests find nothing.
    const none = (v: string) => ({ ...annotated(v), hotspots: { annotation: [] } });
    const attempts = new Map<string, number>();
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      const p = decodeURIComponent(u.pathname);
      if (p.startsWith('/ensembl/canonical-transcript/')) {
        const n = (attempts.get(p) ?? 0) + 1;
        attempts.set(p, n);
        await new Promise((resolve, reject) => {
          const timer = n === 1 ? undefined : setTimeout(resolve, 100);
          init.signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))));
        });
        return json({ transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['BRAF'] });
      }
      if (p.startsWith('/annotation/ENSP1:')) return json({ ...none('x'), hgvsg: null, annotation_summary: { ...annotated('x').annotation_summary, genomicLocation: { chromosome: '7', start: 9, end: 9, referenceAllele: 'A', variantAllele: 'T' } } });
      if (init.method === 'POST' && p === '/annotation') return json((JSON.parse(String(init.body)) as string[]).map((v) => none(v)));
      if (p === '/version') return json({});
      // I5 verifies the HGVS-g it built for the gene row.
      if (p.startsWith('/annotation/7:g.')) return json(none(p.replace('/annotation/', '')));
      return json([]);
    };
    const r = await onFakeClock(() => batch({ variants: ['7:g.1A>T', 'BRAF V600E'], genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, { GENOME_NEXUS_TIMEOUT_MS: '1000' }, fetch));
    const late = "the batch stopped waiting for this variant's reference before it finished";
    expect(r.rows.map((row) => [row.status, row.error])).toEqual([
      ['annotated', null],
      ['annotated', null],
    ]);
    expect(r.rows[0]?.annotation?.warnings.filter((w) => w.includes(late))).toEqual([]);
    expect(r.rows[1]?.annotation?.warnings).toEqual([
      `Protein numbering wasn't checked against the mskcc transcript: ${late}.`,
      `Upstream's hotspot annotation found none, and the cross-check could compare this variant only on the mskcc transcript, which wasn't available (it wasn't requested, because ${late}), so hotspots are unavailable for this call.`,
    ]);
    expect(r.rows[1]?.annotation?.enrichments?.hotspots).toEqual({ status: 'unavailable' });
  });
});

// Last in the file: logUnexpectedAsJson sends every later unexpected error to its writer.
describe('an unexpected error in a batch row', () => {
  it('is logged by its type only, through logUnexpected: on stderr over stdio, as JSON over HTTP (X5, H5)', async () => {
    const config = loadConfig({});
    const broken = { request: () => Promise.reject(new TypeError('7:g.140453136A>T broke')), version: () => Promise.resolve({}) } as unknown as GenomeNexusClient;
    const run = () => annotateBatch(broken, config, { variants: ['7:g.140453136A>T', '7:g.140453137A>T'], genome_build: 'GRCh37' });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const r = await run();
      expect(r.rows.map((row) => row.error?.code)).toEqual(['UPSTREAM_ERROR', 'UPSTREAM_ERROR']);
      expect(stderr.mock.calls).toEqual([['genome-nexus-mcp: unexpected TypeError in a tool call'], ['genome-nexus-mcp: unexpected TypeError in a tool call']]);
      stderr.mockClear();
      const lines: string[] = [];
      logUnexpectedAsJson((l) => lines.push(l));
      await run();
      expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
        { tool: null, build: null, latency_ms: null, status: 'unexpected TypeError' },
        { tool: null, build: null, latency_ms: null, status: 'unexpected TypeError' },
      ]);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('BatchReferences (A8)', () => {
  it("doesn't make a row late for a quiet-period send when its ask is in an earlier request still unanswered, and sends its next ask", async () => {
    // Rows 0 and 1 ask; request 1 goes out and doesn't answer. Row 0 asks again (as an I3 row does); row 1 hasn't
    // finished, so request 2 waits for it, and goes out once no row has asked for 100 ms. Row 1 isn't late: its
    // ask is in request 1. Its next ask goes in request 3, once row 0 has finished.
    const bodies: string[][] = [];
    let first = true;
    const client = {
      request: (_build: string, req: { body?: unknown }) => {
        const sent = req.body as string[];
        bodies.push(sent);
        if (first) {
          first = false;
          return new Promise(() => {});
        }
        return Promise.resolve(sent.map((v) => ({ originalVariantQuery: v, successfully_annotated: true })));
      },
    } as unknown as GenomeNexusClient;
    const refs = new BatchReferences(client, 'GRCh37', 2, { signal: new AbortController().signal, ms: 60_000 }, 100);
    void refs.request(0, '7:g.1A>T', 'uniprot');
    void refs.request(1, '7:g.2A>T', 'uniprot');
    const second = refs.request(0, '7:g.3A>T', 'uniprot');
    await second;
    expect(bodies).toEqual([['7:g.1A>T', '7:g.2A>T'], ['7:g.3A>T']]);
    const next = refs.request(1, '7:g.4A>T', 'uniprot');
    refs.finished(0);
    await expect(next).resolves.toEqual({ originalVariantQuery: '7:g.4A>T', successfully_annotated: true });
    expect(bodies).toEqual([['7:g.1A>T', '7:g.2A>T'], ['7:g.3A>T'], ['7:g.4A>T']]);
    refs.close();
  });

  /** A BatchReferences over a client that answers every reference request at once, recording each body. */
  const answering = (rows: number, quietMs: number): { refs: BatchReferences; bodies: string[][] } => {
    const bodies: string[][] = [];
    const client = {
      request: (_build: string, req: { body?: unknown }) => {
        bodies.push(req.body as string[]);
        return Promise.resolve((req.body as string[]).map((v) => ({ originalVariantQuery: v, successfully_annotated: true })));
      },
    } as unknown as GenomeNexusClient;
    return { refs: new BatchReferences(client, 'GRCh37', rows, { signal: new AbortController().signal, ms: 60_000 }, quietMs), bodies };
  };

  it("sends an ask at once when every unfinished row that hasn't asked is late, and counts a late row's refused ask as asked (A8)", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { refs, bodies } = answering(2, 100);
      const asked = refs.asked(1);
      // Row 1 never asks: 100 ms after row 0's ask, it goes out alone, and row 1 is late.
      const first = refs.request(0, '7:g.1A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(100);
      await first;
      expect(bodies).toEqual([['7:g.1A>T']]);
      // Row 0 asks again (as an I3 row does): row 1, unfinished, is late, so nothing is waited for.
      void refs.request(0, '7:g.3A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(0);
      expect(bodies).toEqual([['7:g.1A>T'], ['7:g.3A>T']]);
      expect(vi.getTimerCount()).toBe(0);
      // A late row's ask is refused, but it has asked: E7's next single annotation needn't wait for it.
      let resolved = false;
      void asked.then(() => (resolved = true));
      await expect(refs.request(1, '7:g.2A>T', 'uniprot')).rejects.toBeInstanceOf(LateReference);
      expect(resolved).toBe(true);
      expect(bodies).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts a running quiet period on each ask from a row that isn\'t late (A8)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { refs, bodies } = answering(3, 100);
      // Row 0 asks at 0 ms and row 1 at 90 ms, while row 2 is open: the quiet period runs from 90 ms, to 190 ms.
      void refs.request(0, '7:g.1A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(90);
      void refs.request(1, '7:g.2A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(99);
      expect(bodies).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(bodies).toEqual([['7:g.1A>T', '7:g.2A>T']]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts the quiet period when progress reports an attempt for rows of which one isn't late, while asks wait, and for no late row alone (A8)", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { refs, bodies } = answering(3, 100);
      // No ask waits: a finished request starts no quiet period.
      refs.progress([0]);
      expect(vi.getTimerCount()).toBe(0);
      // Rows 0 and 2 ask; row 1 doesn't, and is late once the request goes out at 100 ms.
      void refs.request(0, '7:g.1A>T', 'uniprot');
      void refs.request(2, '7:g.2A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(100);
      expect(bodies).toEqual([['7:g.1A>T', '7:g.2A>T']]);
      // Row 0 asks again at 100 ms and waits for row 2, which isn't late. A request of rows 1 and 2 finishing at
      // 150 ms restarts the quiet period; one of row 1 alone, at 249 ms, doesn't, so the ask goes out at 250 ms.
      void refs.request(0, '7:g.3A>T', 'uniprot');
      await vi.advanceTimersByTimeAsync(50);
      refs.progress([1, 2]);
      await vi.advanceTimersByTimeAsync(99);
      expect(bodies).toHaveLength(1);
      refs.progress([1]);
      await vi.advanceTimersByTimeAsync(1);
      expect(bodies).toEqual([['7:g.1A>T', '7:g.2A>T'], ['7:g.3A>T']]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a late row\'s asks without sending them, and leaves no timer when closed (A8)', async () => {
    const bodies: string[][] = [];
    const client = {
      request: (_build: string, req: { body?: unknown }) => {
        bodies.push(req.body as string[]);
        return Promise.resolve((req.body as string[]).map((v) => ({ originalVariantQuery: v, successfully_annotated: true })));
      },
    } as unknown as GenomeNexusClient;
    const refs = new BatchReferences(client, 'GRCh37', 2, { signal: new AbortController().signal, ms: 60_000 }, 50);
    // Row 1 never asks: after 50 ms with no ask, row 0's ask goes out alone and row 1 is late.
    await refs.request(0, '7:g.1A>T', 'uniprot');
    await expect(refs.request(1, '7:g.2A>T', 'uniprot')).rejects.toBeInstanceOf(LateReference);
    expect(bodies).toEqual([['7:g.1A>T']]);
    // An ask waiting for another row holds a quiet-period timer; close() clears it.
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    const waiting = new BatchReferences(client, 'GRCh37', 2, { signal: new AbortController().signal, ms: 60_000 }, 60_000);
    const before = timers();
    void waiting.request(0, '7:g.1A>T', 'uniprot');
    expect(timers()).toBe(before + 1);
    waiting.close();
    expect(timers()).toBe(before);
  });
});
