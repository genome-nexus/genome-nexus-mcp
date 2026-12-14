// annotate_variants_batch (spec A10–A14, E7) on recorded upstream responses (re-record: npm run fixtures:record),
// plus fakes for chunking, concurrency, the time budget and the wrong-build stop, which no recording shows.
import { describe, expect, it } from 'vitest';
import { annotateBatch, CHUNK_SIZE, summarizeBatch, type BatchArgs } from '../src/batch.js';
import { GenomeNexusClient, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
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
    // A12: genomic HGVS in one batch request, chromosome/start/end/ref/alt in another, the gene change alone.
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => [new URL(c.url).pathname, c.body])).toEqual([
      ['/annotation', ['7:g.140453136A>T', '7:g.140453136C>T']],
      [
        '/annotation/genomic',
        [
          { chromosome: '12', start: 25398284, end: 25398284, referenceAllele: 'C', variantAllele: 'T' },
          { chromosome: '7', start: 55242465, end: 55242479, referenceAllele: 'GGAATTAAGAGAAGC', variantAllele: '-' },
        ],
      ],
    ]);
    for (const c of posts) expect(new URL(c.url).searchParams.get('isoformOverrideSource')).toBe('mskcc');
    // Single genomic requests: E7's re-query, and I5's check of the gene row's genomic HGVS.
    const singles = calls.map((c) => [c.method, decodeURIComponent(new URL(c.url).pathname)]).filter(([m, p]) => m === 'GET' && p?.startsWith('/annotation/7:g.'));
    expect(singles.map(([, p]) => p).sort()).toEqual(['/annotation/7:g.140453136A>T', '/annotation/7:g.140453136C>T']);
    expect(calls.every((c) => new URL(c.url).host === 'www.genomenexus.org')).toBe(true);
  });

  it('annotates on GRCh38 with the mskcc transcript and gives its data notes once (A12, B5, B8)', async () => {
    const r = await batch({ variants: ['7:g.140753336A>T', 'BRAF V600E'], genome_build: 'GRCh38' });
    expect(r.rows.map((row) => [row.status, row.transcript_id, row.annotation?.transcript.protein_change])).toEqual([
      ['annotated', 'ENST00000646891', 'p.V600E'],
      ['annotated', 'ENST00000646891', 'p.V600E'],
    ]);
    expect(r.provenance).toMatchObject({ build: 'GRCh38', upstream_host: 'grch38.genomenexus.org', isoform_source: 'mskcc' });
    expect(r.provenance.data_notes).toHaveLength(2);
    expect(summarizeBatch(r).split('\n')).toEqual([
      '2 variants on GRCh38 (mskcc isoforms): 2 annotated, 0 needs_disambiguation, 0 error.',
      '0. 7:g.140753336A>T: BRAF p.V600E, missense_variant, on ENST00000646891.',
      '1. BRAF V600E: BRAF p.V600E, missense_variant, on ENST00000646891 (1 warnings).',
    ]);
    // F18: the gene row's genomic HGVS came from complemented alleles.
    expect(r.rows[1]?.annotation?.warnings[0]).toMatch(/^Upstream gave the alleles of BRAF p\.V600E on the transcript strand/);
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

  it(`sends genomic HGVS in chunks of ${CHUNK_SIZE}, with at most the configured number of requests in flight (A12)`, async () => {
    let inFlight = 0;
    let most = 0;
    const sizes: number[] = [];
    const slow: FetchLike = async (url, init) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (init.method === 'POST') sizes.push((JSON.parse(String(init.body)) as unknown[]).length);
      return fake()(url, init);
    };
    const variants = Array.from({ length: 60 }, (_, i) => `7:g.${140453000 + i}A>T`);
    const r = await batch({ variants, genome_build: 'GRCh37' }, { GENOME_NEXUS_UPSTREAM_CONCURRENCY: '2' }, slow);
    expect(sizes.sort((a, b) => b - a)).toEqual([25, 25, 10]);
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
    expect(r.rows[0]?.error?.code).toBe('UPSTREAM_TIMEOUT');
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
    expect(r.warnings[0]).toContain('2 more that upstream failed without a cause');
  });

});
