// find_variants (spec A15) on recorded upstream responses (re-record: npm run fixtures:record), plus fakes for
// failures and for answers no recording shows.
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { findVariants, type FindVariantsArgs } from '../src/findvariants.js';
import { replayFetch } from './support/replay.js';

function find(args: FindVariantsArgs, env: Record<string, string> = {}, fetch: FetchLike = replayFetch(), ms = 60_000) {
  const config = loadConfig(env);
  return findVariants(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, callDeadline(ms));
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

/**
 * A fake upstream for gene G, whose mskcc transcript ENST1 (protein ENSP1) can't resolve p.Q61H, and whose search
 * gives `hits` (an HGVS-g, with ENSP1:p.Gln61His, or an HGVS-g and its HGVS p. list); each genomic annotation
 * answers from `genomic`, keyed by HGVS-g.
 */
function searchFake(hits: readonly (string | readonly [string, readonly string[]])[], genomic: Readonly<Record<string, Record<string, unknown> | 'fail'>>): FetchLike {
  return (url) => {
    const u = new URL(url);
    if (u.pathname === '/version') return Promise.resolve(json({}));
    if (u.pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(json({ transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }));
    if (u.pathname === '/search') {
      const results = hits.map((h) => (typeof h === 'string' ? { variant: h, hgvsp: ['ENSP1:p.Gln61His'] } : { variant: h[0], hgvsp: h[1] }));
      return Promise.resolve(json([{ results }]));
    }
    const id = decodeURIComponent(u.pathname.replace('/annotation/', ''));
    if (id.startsWith('ENSP1:')) return Promise.resolve(json({ successfully_annotated: false, errorMessage: 'Could not uniquely determine nucleotide change' }));
    const g = genomic[id];
    if (g === undefined || g === 'fail') return Promise.resolve(json({ successfully_annotated: false, errorMessage: 'Error from VEP' }));
    const [chromosome = '', rest = ''] = id.split(':g.');
    const m = /^([0-9]+)([ACGT])>([ACGT])$/.exec(rest);
    return Promise.resolve(
      json({
        successfully_annotated: true,
        annotation_summary: {
          genomicLocation: { chromosome, start: Number(m?.[1]), end: Number(m?.[1]), referenceAllele: m?.[2], variantAllele: m?.[3] },
          transcriptConsequenceSummary: { transcriptId: 'ENST1', hgvsc: 'ENST1:c.183A>T', hgvsp: 'p.Gln61His', hgvspShort: 'p.Q61H', ...g },
        },
      }),
    );
  };
}

describe('find_variants on recorded responses (A15)', () => {
  it('gives the one variant the transcript resolves BRAF V600E to on GRCh37, verified, with no annotation (A15, I2, I5, E1, E2)', async () => {
    const r = await find({ query: 'BRAF V600E', genome_build: 'GRCh37' });
    expect(r.candidates).toEqual([
      { hgvsg: '7:g.140453136A>T', chromosome: '7', start: 140453136, end: 140453136, ref: 'A', alt: 'T', transcript_id: 'ENST00000288602' },
    ]);
    expect(r).toMatchObject({ query: 'BRAF V600E', gene: 'BRAF', found_by: 'transcript', note: null, warnings: [] });
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, upstream_host: 'www.genomenexus.org', transcript_id: 'ENST00000288602', isoform_source: 'mskcc', data_notes: [] });
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl VEP', 'Ensembl']);
  });

  it("gives BRAF V600E on GRCh38's mskcc transcript, with B8's note (A15, B5, B8)", async () => {
    const r = await find({ query: 'BRAF V600E', genome_build: 'GRCh38' });
    expect(r.candidates).toMatchObject([{ hgvsg: '7:g.140753336A>T', ref: 'A', alt: 'T', transcript_id: 'ENST00000646891' }]);
    expect(r.provenance.data_notes.join(' ')).toContain('GRCh38 results come from older Genome Nexus server software');
  });

  it('resolves a cDNA change, on the default build (A15, B3)', async () => {
    const r = await find({ query: 'KRAS c.35G>A' });
    expect(r.candidates).toMatchObject([{ hgvsg: '12:g.25398284C>T', ref: 'C', alt: 'T', transcript_id: 'ENST00000311936' }]);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
  });

  it.each([
    ['GRCh37', 25380275],
    ['GRCh38', 25227341],
  ] as const)('gives both SNVs that cause KRAS Q61H on %s, found by search (A15, I3)', async (build, start) => {
    const r = await find({ query: 'KRAS Q61H', genome_build: build });
    expect(r.candidates).toEqual([
      { hgvsg: `12:g.${start}T>A`, chromosome: '12', start, end: start, ref: 'T', alt: 'A', transcript_id: 'ENST00000311936' },
      { hgvsg: `12:g.${start}T>G`, chromosome: '12', start, end: start, ref: 'T', alt: 'G', transcript_id: 'ENST00000311936' },
    ]);
    expect(r.found_by).toBe('search');
    expect(r.warnings).toEqual(["Upstream couldn't resolve KRAS p.Q61H on ENST00000311936 directly, so Genome Nexus search was used."]);
  });

  it('finds a nonsense change by search too: TP53 Y220* (A15, I3)', async () => {
    const r = await find({ query: 'TP53 Y220*', genome_build: 'GRCh37' });
    expect(r.candidates.map((c) => c.hgvsg)).toEqual(['17:g.7578189A>C', '17:g.7578189A>T']);
  });

  it('returns an empty list with a note when neither the transcript nor search finds a variant (E9)', async () => {
    const r = await find({ query: 'BRAF V9999E', genome_build: 'GRCh37' });
    expect(r).toMatchObject({ candidates: [], found_by: null });
    expect(r.note).toBe(
      "No genomic variant was found that causes p.V9999E on BRAF's mskcc transcript ENST00000288602 on GRCh37: the transcript couldn't resolve it, and search gave none. Check the change.",
    );
    // Upstream's own answer for the transcript route is kept, quoted.
    expect(r.warnings[1]).toMatch(/^Genome Nexus's answer for ENSP00000288602:p\.Val9999Glu was: "Unable to parse HGVS notation/);
  });

  it('gives a change other than an SNV without a genomic HGVS, and on GRCh38 without alleles (I5a)', async () => {
    const r38 = await find({ query: 'BRAF c.1799_1800delinsAA', genome_build: 'GRCh38' });
    expect(r38.candidates).toMatchObject([{ hgvsg: null, chromosome: '7', start: 140753335, end: 140753336, ref: null, alt: null, transcript_id: 'ENST00000646891' }]);
    expect(r38.warnings.join(' ')).toContain("isn't a single-nucleotide change, so it is annotated as given and no genomic HGVS is built for it");
    expect(r38.warnings.join(' ')).toContain('genome-nexus/genome-nexus#898');
    const r37 = await find({ query: 'EGFR c.2235_2249del', genome_build: 'GRCh37' });
    expect(r37.candidates).toMatchObject([{ hgvsg: null, ref: 'GGAATTAAGAGAAGC', alt: '-', transcript_id: 'ENST00000275493' }]);
  });

  it('reports the official symbol for a synonym (F23)', async () => {
    const r = await find({ query: 'p53 R273H', genome_build: 'GRCh37' });
    expect(r.gene).toBe('TP53');
    expect(r.candidates.map((c) => c.hgvsg)).toEqual(['17:g.7577120C>T']);
    expect(r.warnings).toEqual(['Genome Nexus resolved the gene symbol p53 to TP53.']);
  });

  it('returns REF_MISMATCH when the reference amino acid is wrong for the transcript (I2, E7)', async () => {
    const e = await failure(find({ query: 'BRAF A600E', genome_build: 'GRCh37' }));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.details).toMatchObject({ build: 'GRCh37', buildDefaulted: false });
  });

  it("returns NOT_FOUND for a cDNA change the transcript can't resolve, without searching (I3)", async () => {
    const e = await failure(find({ query: 'BRAF c.99999T>A', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain("could not resolve BRAF c.99999T>A on BRAF's mskcc transcript ENST00000288602 on GRCh37");
  });

  it("returns NOT_FOUND for a protein change on a transcript with no protein, without asking upstream to resolve it", async () => {
    // Recorded: MALAT1's mskcc transcript ENST00000534336 has no protein.
    const e = await failure(find({ query: 'MALAT1 V600E', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe("The mskcc transcript of MALAT1 on GRCh37, ENST00000534336, has no protein, so p.V600E can't be resolved on it. Give the variant by its genomic position to annotate_variant instead (genomic HGVS or chromosome,start,end,ref,alt), with genome_build.");
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND for an unknown gene on %s (I7)', async (build) => {
    const e = await failure(find({ query: 'NOTAGENE1 V600E', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Genome Nexus on ${build} has no transcript for gene symbol NOTAGENE1: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.`);
  });
});

describe('find_variants on answers no recording shows', () => {
  it("fails with UPSTREAM_ERROR, sending no annotation request, when upstream's transcript or protein ID isn't an Ensembl one (X1)", async () => {
    // Faked: recorded IDs are all ENST or ENSP and 11 digits; one with '/' or '&' can't be made to come back on demand.
    for (const ids of [{ transcriptId: 'ENST1/../x', proteinId: 'ENSP1' }, { transcriptId: 'ENST1', proteinId: 'ENSP1&x=1' }]) {
      const urls: string[] = [];
      const fetch: FetchLike = (url) => {
        urls.push(url);
        const u = new URL(url);
        if (u.pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(json({ ...ids, hugoSymbols: ['G'] }));
        return Promise.resolve(json({}));
      };
      const e = await failure(find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch));
      expect([ids, e.code, e.message]).toEqual([ids, 'UPSTREAM_ERROR', 'Genome Nexus (GRCh37) gave no usable mskcc transcript for gene G. Try again later.']);
      expect(urls.some((u) => new URL(u).pathname.startsWith('/annotation/'))).toBe(false);
    }
  });

  it('leaves out a search candidate upstream annotates as another change or on another transcript, with a warning (I3)', async () => {
    const fetch = searchFake(['1:g.100C>A', '1:g.100C>G', '1:g.100C>T'], { '1:g.100C>A': {}, '1:g.100C>G': { hgvspShort: 'p.Q61D' }, '1:g.100C>T': { transcriptId: 'ENST9' } });
    const r = await find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch);
    expect(r.candidates.map((c) => c.hgvsg)).toEqual(['1:g.100C>A']);
    expect(r.warnings).toEqual([
      "Upstream couldn't resolve G p.Q61H on ENST1 directly, so Genome Nexus search was used.",
      'Search also gave 1:g.100C>G, which upstream annotates as p.Q61D on ENST1, so it is left out.',
      'Search also gave 1:g.100C>T, which upstream annotates as p.Q61H on ENST9, so it is left out.',
    ]);
  });

  it('returns an empty list with a note when search gives candidates but none is annotated as the change (E9)', async () => {
    const fetch = searchFake(['1:g.100C>G'], { '1:g.100C>G': { hgvspShort: 'p.Q61D' } });
    const r = await find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch);
    expect(r).toMatchObject({ candidates: [], found_by: null });
    expect(r.note).toContain('and search gave none annotated as it.');
    expect(r.warnings).toEqual([
      "Upstream couldn't resolve G p.Q61H on ENST1 directly, so Genome Nexus search was used.",
      'Search also gave 1:g.100C>G, which upstream annotates as p.Q61D on ENST1, so it is left out.',
      'Genome Nexus\'s answer for ENSP1:p.Gln61His was: "Could not uniquely determine nucleotide change"',
    ]);
  });

  // #143: I3 keeps the candidates that cause the change before it prefers SNVs. Faked: no live keyword was found
  // whose search gives an SNV causing another change beside a longer change causing the queried one (30 "GENE p.X123Y"
  // keywords probed live on each build, stops and multi-nucleotide changes among them, on 2026-12-15).
  const stop = { hgvspShort: 'p.Q61*', hgvsp: 'p.Gln61Ter' };
  it('gives a deletion that causes the change when the only SNV search gives causes another (I3, A15, #143)', async () => {
    const fetch = searchFake([['1:g.100C>A', ['ENSP1:p.Gln61Lys']], ['1:g.99_100del', ['ENSP1:p.Gln61Ter']]], { '1:g.99_100del': stop });
    const r = await find({ query: 'G Q61*', genome_build: 'GRCh37' }, {}, fetch);
    expect([r.found_by, r.candidates.map((c) => c.hgvsg), r.note]).toEqual(['search', ['1:g.99_100del'], null]);
  });

  it('gives every deletion that causes the change, sorted, when the only SNV search gives causes another (I3, A15, #143)', async () => {
    const hits = [['1:g.99_100del', ['ENSP1:p.Gln61Ter']], ['1:g.100C>A', ['ENSP1:p.Gln61Lys']], ['1:g.97_98del', ['ENSP1:p.Gln61Ter']]] as const;
    const r = await find({ query: 'G Q61*', genome_build: 'GRCh37' }, {}, searchFake(hits, { '1:g.97_98del': stop, '1:g.99_100del': stop }));
    expect([r.found_by, r.candidates.map((c) => c.hgvsg)]).toEqual(['search', ['1:g.97_98del', '1:g.99_100del']]);
  });

  it('gives only the SNV when an SNV and a deletion both cause the change, and an empty list when neither does (I3, E9, #143)', async () => {
    const both = await find({ query: 'G Q61*', genome_build: 'GRCh37' }, {}, searchFake([['1:g.100C>T', ['ENSP1:p.Gln61Ter']], ['1:g.99_100del', ['ENSP1:p.Gln61Ter']]], { '1:g.100C>T': stop, '1:g.99_100del': stop }));
    expect(both.candidates.map((c) => c.hgvsg)).toEqual(['1:g.100C>T']);
    const neither = await find({ query: 'G Q61*', genome_build: 'GRCh37' }, {}, searchFake([['1:g.100C>A', ['ENSP1:p.Gln61Lys']], ['1:g.99_100del', ['ENSP2:p.Gln61Ter']]], {}));
    expect(neither).toMatchObject({ candidates: [], found_by: null });
    expect(neither.note).toContain('and search gave none.');
  });

  it("fails with UPSTREAM_ERROR when upstream can't annotate a search candidate, rather than leaving it out", async () => {
    const fetch = searchFake(['1:g.100C>A', '1:g.100C>G'], { '1:g.100C>A': {}, '1:g.100C>G': 'fail' });
    const e = await failure(find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toBe('Genome Nexus (GRCh37) search gave 1:g.100C>G, but annotating it to check it failed.');
    expect(e.details).toMatchObject({ upstreamText: 'Error from VEP', build: 'GRCh37' });
  });

  it('fails with REF_MISMATCH, without a diagnostic call, when a search candidate gives a reference mismatch (E7, B6)', async () => {
    const fake = searchFake(['1:g.100C>A', '1:g.100C>G'], { '1:g.100C>A': {} });
    const urls: string[] = [];
    const fetch: FetchLike = (url, init) => {
      urls.push(url);
      return decodeURIComponent(url).includes('1:g.100C>G')
        ? Promise.resolve(json({ successfully_annotated: false, errorMessage: 'Reference allele extracted from 1:100-100 (A) does not match reference allele given by HGVS notation 1:g.100C>G (C)' }))
        : fake(url, init);
    };
    const e = await failure(find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toBe("Genome Nexus (GRCh37) search gave 1:g.100C>G, but its reference allele doesn't match GRCh37 when annotated, so it couldn't be checked. Check the change and the build.");
    expect(e.details).toMatchObject({ build: 'GRCh37' });
    expect(urls.some((u) => u.includes('grch38'))).toBe(false);
  });

  it('fails with UPSTREAM_ERROR when upstream resolves the change on another transcript (I2)', async () => {
    const fetch: FetchLike = (url) => {
      const u = new URL(url);
      if (u.pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(json({ transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }));
      if (u.pathname.startsWith('/annotation/')) return Promise.resolve(json({ successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST2' } } }));
      return Promise.resolve(json({}));
    };
    const e = await failure(find({ query: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('not on ENST1, the mskcc transcript it was asked on');
  });

  it("fails with UPSTREAM_TIMEOUT when a request hasn't finished at the call's deadline (E5b)", async () => {
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) =>
      new URL(url).pathname === '/search'
        ? new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
        : replay(url, init);
    const e = await failure(find({ query: 'KRAS Q61H', genome_build: 'GRCh37' }, {}, fetch, 300));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(e.details).toMatchObject({ build: 'GRCh37' });
  });

  it('returns INVALID_INPUT for a query that is not a gene and change, without calling upstream (X1)', async () => {
    // I1: every such query gets this tool's two formats, whether or not it is another §4 format.
    for (const query of ['7:g.140453136A>T', 'rs113488022', 'ENST00000288602:c.1799T>A', '7,140453136,140453136,A,T', 'BRAF', 'BRAF V600', '']) {
      const e = await failure(find({ query }, {}, noUpstream));
      expect([query, e.code, e.message]).toEqual([
        query,
        'INVALID_INPUT',
        'query must be a gene and a protein change, e.g. "BRAF V600E" or "TP53 p.R273H", or a gene and a cDNA change, e.g. "KRAS c.35G>A". To annotate a genomic variant, a transcript HGVS or an rsID, use annotate_variant.',
      ]);
    }
  });

  it('returns BUILD_UNAVAILABLE for a turned-off build (B9)', async () => {
    const e = await failure(find({ query: 'BRAF V600E', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
  });
});
