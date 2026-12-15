// annotateVariant against recorded upstream responses (re-record: npm run fixtures:record), plus
// fakes for paths a recording can't produce on demand. Assertions use fields that shouldn't drift.
import { describe, expect, it } from 'vitest';
import { annotateVariant, type AnnotateArgs } from '../src/annotate.js';
import { disambiguation } from '../src/disambiguate.js';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { replayFetch } from './support/replay.js';

function setup(env: Record<string, string> = {}, fetch: FetchLike = replayFetch()) {
  const config = loadConfig(env);
  return { config, client: new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }) };
}

const annotate = (args: AnnotateArgs, env: Record<string, string> = {}, fetch?: FetchLike) => {
  const { client, config } = setup(env, fetch);
  return annotateVariant(client, config, args, callDeadline(60_000));
};

async function failure(p: Promise<unknown>): Promise<GnError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GnError) return e;
    throw e;
  }
  throw new Error('expected a GnError');
}

/** A fetch that answers /version and returns `body` for everything else, counting calls. */
function fake(body: (url: string) => unknown) {
  const urls: string[] = [];
  const fetch: FetchLike = (url) => {
    urls.push(url);
    const json = new URL(url).pathname === '/version' ? { genomeNexus: { server: { version: '9.9' } } } : body(url);
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
  };
  return { fetch, urls };
}

/** Recorded responses with every entrezGeneId replaced by `value`, since no recorded one is anything but digits (#136). */
function entrezAs(value: string): FetchLike {
  const replay = replayFetch();
  return async (url, init) => {
    const res = await replay(url, init);
    const text = (await res.text()).replace(/"entrezGeneId":"[0-9]+"/g, `"entrezGeneId":${JSON.stringify(value)}`);
    return new Response(text, { status: res.status, headers: res.headers });
  };
}

describe('annotateVariant on recorded responses', () => {
  it('annotates genomic HGVS on GRCh37 with the default fields and provenance (q01: A1, B4, B5, E1, A9)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' });
    expect(a.variant).toEqual({ hgvsg: '7:g.140453136A>T', chromosome: '7', start: 140453136, end: 140453136, ref: 'A', alt: 'T', type: 'SNP' });
    expect(a.gene).toEqual({ symbol: 'BRAF', entrez_id: '673' });
    expect(a.transcript).toMatchObject({
      transcript_id: 'ENST00000288602',
      refseq_id: 'NM_004333.4',
      protein_change: 'p.V600E',
      hgvsp: 'p.Val600Glu',
      consequence: 'missense_variant',
      variant_classification: 'Missense_Mutation',
      exon: '15/18',
    });
    expect(a.predictions.sift.prediction).toBe('deleterious');
    expect(a.predictions.polyphen.prediction).toBe('probably_damaging');
    expect(a.predictions.alphamissense.prediction).toBe('pathogenic');
    expect(a.oncokb_link?.url).toBe('https://www.oncokb.org/gene/BRAF/V600E');
    expect(a.oncokb_link?.label).toContain('No OncoKB data');
    expect(a.transcripts).toBeUndefined();
    expect(a.provenance).toMatchObject({
      build: 'GRCh37',
      build_defaulted: false,
      upstream_host: 'www.genomenexus.org',
      transcript_id: 'ENST00000288602',
      isoform_source: 'mskcc',
      data_notes: [],
    });
    expect(a.provenance.genome_nexus_version).toMatch(/^\d+\.\d+/);
  });

  it('annotates chromosome/start/end/ref/alt input (q21)', async () => {
    const a = await annotate({ variant: '17,7577120,7577120,C,T', genome_build: 'GRCh37' });
    expect(a.transcript.protein_change).toBe('p.R273H');
    expect(a.transcript.transcript_id).toBe('ENST00000269305');
  });

  it('annotates on GRCh38 with the data note (q02: B5, B8)', async () => {
    const a = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38' });
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.provenance.upstream_host).toBe('grch38.genomenexus.org');
    expect(a.provenance.data_notes.join(' ')).toContain('live from Ensembl');
    // F2: a source missing from a build is unavailable, not "no data".
    expect(a.predictions.alphamissense).toEqual({ score: null, prediction: null });
    expect(a.provenance.data_notes.join(' ')).toContain('AlphaMissense is not available on GRCh38');
  });

  it('gives no protein change, and no OncoKB link, for an intronic variant (A1, A9)', async () => {
    const a = await annotate({ variant: '17:g.7578600G>A', genome_build: 'GRCh37', transcripts: 'all' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000269305', consequence: 'intron_variant', protein_change: null });
    expect(a.oncokb_link).toBeUndefined();
    // Upstream's placeholder (p.*126*) must not appear as a protein change anywhere.
    expect(JSON.stringify(a)).not.toContain('*126*');
  });

  it('keeps a splice-site protein change, which upstream gives without hgvsp (A1, A9)', async () => {
    const a = await annotate({ variant: '17:g.7578555C>T', genome_build: 'GRCh37' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000269305', protein_change: 'p.X126_splice', hgvsp: null });
    expect(a.oncokb_link?.url).toBe('https://www.oncokb.org/gene/TP53/X126_splice');
  });

  it('gives the variant-level consequence for an intergenic variant (A1)', async () => {
    const a = await annotate({ variant: '13:g.55000000G>A', genome_build: 'GRCh37' });
    expect(a.transcript).toMatchObject({ transcript_id: null, consequence: 'intergenic_variant', protein_change: null });
    expect(a.gene.symbol).toBeNull();
    expect(a.warnings.join(' ')).toContain('no transcript for this variant');
  });

  it('lists every transcript, marking the selected one (A7)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37', transcripts: 'all' });
    expect(a.transcripts?.filter((t) => t.selected)).toEqual([
      { transcript_id: 'ENST00000288602', protein_change: 'p.V600E', consequence: 'missense_variant', selected: true },
    ]);
    expect(a.transcripts?.length).toBeGreaterThan(1);
  });

  it('gives no OncoKB link unless the isoform source is mskcc (A9)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37', isoform_source: 'uniprot' });
    expect(a.provenance.isoform_source).toBe('uniprot');
    expect(a.oncokb_link).toBeUndefined();
  });

  it('warns when protein numbering differs from upstream\'s default transcript (A8, F6)', async () => {
    const a = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38' });
    const warning = a.warnings.find((w) => w.startsWith('Protein numbering differs'));
    expect(warning).toContain('p.V600E on ENST00000646891 (mskcc)');
    expect(warning).toContain('p.V640E on ENST00000288602 (uniprot)');
  });

  it('gives no numbering warning when both sources pick the same transcript (A8)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37', isoform_source: 'uniprot' });
    expect(a.warnings).toEqual([]);
  });

  it('gives no numbering warning when both transcripts agree (A8)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' });
    expect(a.warnings).toEqual([]);
  });

  it('adds ClinVar and hotspots when asked (A3, E2)', async () => {
    const a = await annotate({ variant: '17,7577120,7577120,C,T', genome_build: 'GRCh37', include: ['clinvar', 'hotspots'] });
    expect(a.enrichments?.clinvar).toMatchObject({
      status: 'found',
      clinical_significance: 'Pathogenic',
      variation_id: '12366',
      link: { url: 'https://www.ncbi.nlm.nih.gov/clinvar/variation/12366/' },
    });
    expect(a.enrichments?.hotspots?.status).toBe('found');
    if (a.enrichments?.hotspots?.status === 'found') {
      expect(a.enrichments.hotspots.hits).toContainEqual(expect.objectContaining({ transcript_id: 'ENST00000269305', residue: 'R273' }));
    }
    const sources = a.provenance.data_sources.map((d) => d.source);
    expect(sources).toEqual(['Ensembl VEP', 'SIFT', 'PolyPhen-2', 'AlphaMissense', 'ClinVar', 'Cancer Hotspots', '3D Hotspots']);
    expect(a.provenance.data_sources.find((d) => d.source === 'ClinVar')?.version).toMatch(/^\d{8}$/);
    // The hits' own data version, not /version's.
    expect(a.provenance.data_sources.find((d) => d.source === 'Cancer Hotspots')?.version).toBe('v2');
    expect(a.warnings).toEqual([]);
  });

  it('warns that GRCh38 hotspot data can miss hits, and gives ClinVar conflicts (A3, F17)', async () => {
    const a = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38', include: ['clinvar', 'hotspots'] });
    expect(a.enrichments?.clinvar).toMatchObject({ status: 'found', variation_id: '13961' });
    if (a.enrichments?.clinvar?.status === 'found') expect(a.enrichments.clinvar.conflicting_classifications).toMatch(/Pathogenic\(\d+\)/);
    // Upstream misses BRAF V600E on GRCh38 (genome-nexus/genome-nexus#898), so A5's cross-check finds it as possible;
    // the "known to miss" warning goes only with "none found".
    if (a.enrichments?.hotspots?.status === 'none_found') expect(a.warnings.join(' ')).toContain('known to miss hotspots');
    else expect(['found', 'possible']).toContain(a.enrichments?.hotspots?.status);
    expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('AlphaMissense');
  });

  it('adds PTMs at the residue, Mutation Assessor and gnomAD when asked (A3, E2)', async () => {
    const a = await annotate({ variant: '7:g.140453139G>A', genome_build: 'GRCh37', include: ['population_frequency', 'ptms', 'mutation_assessor'] });
    expect(a.transcript.protein_change).toBe('p.T599I');
    expect(a.enrichments?.ptms).toEqual({ status: 'found', ptms: [expect.objectContaining({ type: 'Phosphorylation', position: 599, uniprot_accession: 'P15056' })] });
    expect(a.enrichments?.mutation_assessor).toMatchObject({ status: 'found', impact: 'high', protein_change: 'p.T599I' });
    expect(a.enrichments?.population_frequency).toEqual({ status: 'none_found' });
    expect(a.provenance.data_sources.map((d) => d.source).slice(4)).toEqual(['gnomAD, through MyVariant.info', 'dbPTM', 'Mutation Assessor']);
  });

  it('reports PTMs as unavailable on GRCh38 when upstream maps them to another version of the transcript (A3, A4)', async () => {
    // ENST00000288602.11 numbers T599 as T639; upstream's PTMs are on ENST00000288602.6 (UniProt numbering).
    const a = await annotate({ variant: '7:g.140753339G>A', genome_build: 'GRCh38', isoform_source: 'uniprot', include: ['ptms', 'mutation_assessor'] });
    expect(a.transcript.protein_change).toBe('p.T639I');
    expect(a.enrichments?.ptms).toEqual({ status: 'unavailable' });
    expect(a.warnings.join(' ')).toContain('ENST00000288602.6, not the selected ENST00000288602.11');
    // Upstream sends no mutation_assessor block for this missense change, as for BRAF V600E on GRCh38 (#48).
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'unavailable' });
    expect(a.warnings).toContain('Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.');
  });

  it('gives gnomAD and Mutation Assessor on GRCh38 (A3)', async () => {
    const a = await annotate({ variant: '17:g.7673802C>T', genome_build: 'GRCh38', include: ['population_frequency', 'mutation_assessor'] });
    expect(a.transcript.protein_change).toBe('p.R273H');
    expect(a.enrichments?.population_frequency).toMatchObject({
      status: 'found',
      gnomad_exome: { allele_frequency: expect.any(Number) },
      gnomad_genome: { allele_frequency: expect.any(Number), allele_count: expect.any(Number), allele_number: expect.any(Number) },
    });
    expect(a.enrichments?.mutation_assessor).toMatchObject({ status: 'found', protein_change: 'p.R273H' });
  });

  // Q6 (#48): what upstream sends for ptms and mutation_assessor when the variant has no protein change
  // to score, recorded on both builds.
  it.each([
    ['intronic', 'GRCh37', '17:g.7579000G>A'],
    ['intronic', 'GRCh38', '17:g.7675682G>A'],
    ['splice acceptor', 'GRCh37', '17:g.7578555C>T'],
    ['splice acceptor', 'GRCh38', '17:g.7675237C>T'],
    ['nonsense', 'GRCh37', '17:g.7578212G>A'],
    ['nonsense', 'GRCh38', '17:g.7674894G>A'],
    ['synonymous (p.R213=)', 'GRCh37', '17:g.7578210T>C'],
    ['synonymous (p.R213=)', 'GRCh38', '17:g.7674892T>C'],
    ['in-frame deletion', 'GRCh37', '17:g.7578458_7578460del'],
    ['in-frame deletion', 'GRCh38', '17:g.7675140_7675142del'],
    ['frameshift', 'GRCh37', '17:g.7578461del'],
    ['frameshift', 'GRCh38', '17:g.7675143del'],
    ['start-lost (p.M1?)', 'GRCh37', '17:g.7579912T>C'],
    ['start-lost (p.M1?)', 'GRCh38', '17:g.7676592C>T'],
  ] as const)('gets a ptms block and no Mutation Assessor score for a TP53 %s variant on %s (A3, A4, Q6)', async (_kind, build, variant) => {
    const a = await annotate({ variant, genome_build: build, include: ['ptms', 'mutation_assessor'] });
    expect(a.transcript.transcript_id).toBe('ENST00000269305');
    // The block comes through (no "sent no" warning); PTMs can still be unavailable by A4's version check.
    expect(a.warnings.join(' ')).not.toContain('Upstream sent no');
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'none_found' });
    // E2 (#48): the "none found" rests on Mutation Assessor though upstream sent no block for it.
    const sources = a.provenance.data_sources.map((d) => d.source);
    expect(sources).toContain('Mutation Assessor');
    // E2 (#154): dbPTM is listed only when PTMs aren't unavailable, though upstream sent the ptms block
    // (A4's version check makes them unavailable in most of these cases).
    expect(sources.includes('dbPTM')).toBe(a.enrichments?.ptms?.status !== 'unavailable');
  });

  it('says none found for PTMs at an intronic position, which has no residue (A3, A4, Q6)', async () => {
    const a = await annotate({ variant: '17:g.7579000G>A', genome_build: 'GRCh37', include: ['ptms'] });
    expect(a.transcript.protein_change).toBeNull();
    expect(a.enrichments?.ptms).toEqual({ status: 'none_found' });
    // E2: upstream sent the ptms block and PTMs are "none found", so dbPTM is listed.
    expect(a.provenance.data_sources.map((d) => d.source)).toContain('dbPTM');
  });

  it('reports Mutation Assessor as unavailable for BRAF V600E on GRCh38, which upstream scores on GRCh37 (A3, A4, Q6)', async () => {
    const grch37 = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37', include: ['ptms', 'mutation_assessor'] });
    expect(grch37.enrichments?.mutation_assessor).toMatchObject({ status: 'found', protein_change: 'p.V600E', score: expect.any(Number) });
    const grch38 = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38', include: ['ptms', 'mutation_assessor'] });
    expect(grch38.transcript.protein_change).toBe('p.V600E');
    expect(grch38.enrichments?.mutation_assessor).toEqual({ status: 'unavailable' });
    // E2: an unavailable result's source isn't listed (#48).
    expect(grch38.provenance.data_sources.map((d) => d.source)).not.toContain('Mutation Assessor');
    // Upstream sends the ptms block on both builds; only mutation_assessor is missing.
    expect([...grch37.warnings, ...grch38.warnings].filter((w) => w.startsWith('Upstream sent no'))).toEqual([
      'Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.',
    ]);
  });

  it.each([
    ['GRCh37', '17:g.7577120C>T'],
    ['GRCh38', '17:g.7673802C>T'],
  ] as const)('gets ptms and a Mutation Assessor score for TP53 p.R273H on %s (A3, Q6)', async (build, variant) => {
    const a = await annotate({ variant, genome_build: build, include: ['ptms', 'mutation_assessor'] });
    expect(a.transcript.protein_change).toBe('p.R273H');
    expect(a.warnings.join(' ')).not.toContain('Upstream sent no');
    expect(a.enrichments?.mutation_assessor).toMatchObject({ status: 'found', protein_change: 'p.R273H', score: expect.any(Number) });
  });

  // #48: upstream leaves out the mutation_assessor block for a missense change it scores. KRAS p.G12D is
  // numbered alike on the mskcc (ENST00000311936) and uniprot (ENST00000256078) transcripts on both builds
  // (A8's recorded reference request); as an SNV it is scored, as a two-base change giving the same p.G12D
  // it gets no block.
  it.each([
    ['GRCh37', '12:g.25398284C>T', '12:g.25398283_25398284delinsGT'],
    ['GRCh38', '12:g.25245350C>T', '12:g.25245349_25245350delinsGT'],
  ] as const)('reports Mutation Assessor as unavailable for KRAS p.G12D from a two-base change on %s, which upstream scores from an SNV (A3, A4, Q6)', async (build, snv, dnv) => {
    const scored = await annotate({ variant: snv, genome_build: build, include: ['ptms', 'mutation_assessor'] });
    expect(scored.transcript.protein_change).toBe('p.G12D');
    expect(scored.enrichments?.mutation_assessor).toMatchObject({ status: 'found', protein_change: 'p.G12D', score: expect.any(Number) });
    expect(scored.warnings.join(' ')).not.toContain('Upstream sent no');
    const missing = await annotate({ variant: dnv, genome_build: build, include: ['ptms', 'mutation_assessor'] });
    expect(missing.transcript).toMatchObject({ transcript_id: 'ENST00000311936', protein_change: 'p.G12D', variant_classification: 'Missense_Mutation' });
    expect(missing.enrichments?.mutation_assessor).toEqual({ status: 'unavailable' });
    // E2: an unavailable result's source isn't listed (#48, #154), so dbPTM is listed only with PTMs available.
    const sources = missing.provenance.data_sources.map((d) => d.source);
    expect(sources).not.toContain('Mutation Assessor');
    expect(sources.includes('dbPTM')).toBe(missing.enrichments?.ptms?.status !== 'unavailable');
    // Only the mutation_assessor block is missing; upstream sends ptms.
    expect(missing.warnings.filter((w) => w.startsWith('Upstream sent no'))).toEqual([
      'Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.',
    ]);
  });

  // #48: a missense SNV on a transcript both isoform sources select (SMIM1, ENST00000444870, recorded on
  // both builds) gets no mutation_assessor block. Whether Mutation Assessor itself has a score for it
  // wasn't checked, so the missing block is unavailable, not "no score" (A4).
  it.each([
    ['GRCh37', '1:g.3691947C>A'],
    ['GRCh38', '1:g.3775383C>A'],
  ] as const)('reports Mutation Assessor as unavailable for SMIM1 p.Q4K on %s, whose block upstream leaves out (A3, A4, Q6)', async (build, variant) => {
    const a = await annotate({ variant, genome_build: build, include: ['ptms', 'mutation_assessor'] });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000444870', protein_change: 'p.Q4K', variant_classification: 'Missense_Mutation' });
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'unavailable' });
    // E2: an unavailable result's source isn't listed (#48, #154), so dbPTM is listed only with PTMs available.
    const sources = a.provenance.data_sources.map((d) => d.source);
    expect(sources).not.toContain('Mutation Assessor');
    expect(sources.includes('dbPTM')).toBe(a.enrichments?.ptms?.status !== 'unavailable');
    expect(a.warnings.filter((w) => w.startsWith('Upstream sent no'))).toEqual([
      'Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.',
    ]);
  });

  // #48: changes Mutation Assessor doesn't score, beyond the TP53 ones above: upstream sends ptms and no
  // mutation_assessor block for a 3'UTR change and an in-frame insertion in KRAS. In a live probe GRCh38
  // took about 31 s to answer the 3'UTR change with ptms requested, past the default 30 s per request
  // (E5), so these calls allow each request longer (the call's 60 s budget is this file's).
  it.each([
    ["3'UTR", 'GRCh37', '12:g.25362679A>C', "3'UTR"],
    ["3'UTR", 'GRCh38', '12:g.25209745A>C', "3'UTR"],
    ['in-frame insertion (p.G13dup)', 'GRCh37', '12:g.25398282_25398283insACC', 'In_Frame_Ins'],
    ['in-frame insertion (p.G13dup)', 'GRCh38', '12:g.25245348_25245349insACC', 'In_Frame_Ins'],
  ] as const)('gets a ptms block and no Mutation Assessor score for a KRAS %s change on %s (A3, A4, Q6)', async (_kind, build, variant, classification) => {
    const slow = { GENOME_NEXUS_TIMEOUT_MS: '55000' };
    const a = await annotate({ variant, genome_build: build, include: ['ptms', 'mutation_assessor'] }, slow);
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000311936', variant_classification: classification });
    expect(a.warnings.join(' ')).not.toContain('Upstream sent no');
    expect(a.enrichments?.ptms?.status).not.toBe('unavailable');
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'none_found' });
    // E2 (#48): the "none found" rests on Mutation Assessor though upstream sent no block for it.
    expect(a.provenance.data_sources.map((d) => d.source).slice(-2)).toEqual(['dbPTM', 'Mutation Assessor']);
  });

  it('says none found for hotspots, PTMs and Mutation Assessor on a GRCh38 intergenic variant, whose blocks upstream leaves out (A3, A4, Q6)', async () => {
    const a = await annotate({ variant: '13:g.55000000G>A', genome_build: 'GRCh38', include: ['hotspots', 'ptms', 'mutation_assessor'] });
    expect(a.transcript.transcript_id).toBeNull();
    expect(a.enrichments).toEqual({ hotspots: { status: 'none_found' }, ptms: { status: 'none_found' }, mutation_assessor: { status: 'none_found' } });
    expect(a.warnings.join(' ')).not.toContain('Upstream sent no');
    // E2 (#48): each "none found" rests on its source though upstream sent no block for it.
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP', 'Cancer Hotspots', 'dbPTM', 'Mutation Assessor', '3D Hotspots']);
  });

  it('says none found for PTMs and Mutation Assessor on an intergenic variant, whose blocks upstream leaves out (A3, A4)', async () => {
    const a = await annotate({ variant: '13:g.55000000G>A', genome_build: 'GRCh37', include: ['population_frequency', 'ptms', 'mutation_assessor'] });
    expect(a.enrichments?.ptms).toEqual({ status: 'none_found' });
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'none_found' });
    expect(a.enrichments?.population_frequency?.status).not.toBe('unavailable');
    // E2 (#48): each "none found" rests on its source though upstream sent no block for it.
    expect(a.provenance.data_sources.map((d) => d.source).slice(-3)).toEqual(['gnomAD, through MyVariant.info', 'dbPTM', 'Mutation Assessor']);
  });

  it('gives gnomAD exome and genome frequencies (A3)', async () => {
    const a = await annotate({ variant: '17,7577120,7577120,C,T', genome_build: 'GRCh37', include: ['population_frequency'] });
    expect(a.enrichments?.population_frequency).toMatchObject({ status: 'found', gnomad_exome: { allele_count: expect.any(Number) } });
  });

  it('gives no record of ClinVar or hotspots for an intergenic variant, and lists their sources (A3, E2)', async () => {
    const a = await annotate({ variant: '13:g.55000000G>A', genome_build: 'GRCh37', include: ['clinvar', 'hotspots'] });
    expect(a.enrichments).toEqual({ clinvar: { status: 'none_found' }, hotspots: { status: 'none_found' } });
    // Upstream sends no hotspots block for it, but "none found" rests on both hotspot datasets (#48).
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP', 'ClinVar', 'Cancer Hotspots', '3D Hotspots']);
  });

  it('adds no enrichment unless asked (A1)', async () => {
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' });
    expect(a.enrichments).toBeUndefined();
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP', 'SIFT', 'PolyPhen-2', 'AlphaMissense']);
  });

  it('reports a wrong build as REF_MISMATCH and checks the other build without switching (q10: B6, E7)', async () => {
    const e = await failure(annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh37' }));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain("doesn't match GRCh37");
    expect(e.message).toContain('It matches GRCh38');
    expect(e.message).toContain("doesn't switch builds");
    expect(e.details.upstreamText).toMatch(/Reference allele .* does not match/);
    expect(e.details).toMatchObject({ build: 'GRCh37', buildDefaulted: false });
  });
});

describe('annotateVariant input and errors', () => {
  it('requires the build for coordinate input, without calling upstream (B2)', async () => {
    const { fetch, urls } = fake(() => ({}));
    const e = await failure(annotate({ variant: '7:g.140453136A>T' }, {}, fetch));
    expect(e.code).toBe('INVALID_INPUT');
    expect(e.message).toContain('genome_build is required');
    expect(urls).toEqual([]);
  });

  const rsid = (fields: Record<string, unknown>) => ({ successfully_annotated: true, seq_region_name: '7', start: 140453136, end: 140453136, ...fields });

  it.each([
    ['an allele string that is not alleles', { allele_string: 'A/<DEL>' }],
    ['no chromosome', { allele_string: 'A/T', seq_region_name: null }],
    ['an SNV spanning two positions', { allele_string: 'A/T', end: 140453137 }],
    ['an insertion with start equal to end', { allele_string: '-/G', end: 140453136 }],
  ])('returns UPSTREAM_ERROR for an rsID with %s, and sends nothing further (I6)', async (_, fields) => {
    const { fetch, urls } = fake(() => rsid(fields));
    const e = await failure(annotate({ variant: 'rs113488022', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain("gave rs113488022 a location or alleles that aren't a valid variant");
    expect(e.message).toContain('Give the variant as genomic HGVS or chromosome,start,end,ref,alt instead.');
    expect(urls.map((u) => new URL(u).pathname)).toEqual(['/annotation/dbsnp/rs113488022']);
  });

  it.each([
    ['no allele string', {}],
    ['no alternate allele', { allele_string: 'A' }],
  ])('returns NOT_FOUND for an rsID with %s (I6)', async (_, fields) => {
    const { fetch } = fake(() => rsid(fields));
    const e = await failure(annotate({ variant: 'rs113488022', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain('lists no alternate allele for rs113488022');
    expect(e.message).toContain('Give the variant as genomic HGVS or chromosome,start,end,ref,alt instead.');
  });

  it('quotes any other upstream failure for an rsID as UPSTREAM_ERROR (E7)', async () => {
    const { fetch } = fake(() => ({ successfully_annotated: false, errorMessage: 'Error from VEP for: rs113488022' }));
    const e = await failure(annotate({ variant: 'rs113488022', genome_build: 'GRCh38' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.upstreamText).toBe('Error from VEP for: rs113488022');
  });

  it('describes a candidate without HGVS p. by its c. change and consequence, or says upstream reported none (I6)', async () => {
    const { fetch } = fake(() =>
      rsid({
        seq_region_name: 'chr7',
        allele_string: 'A/C/G/T',
        annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST00000288602', hugoGeneSymbol: 'BRAF' } },
        transcript_consequences: [
          { transcript_id: 'ENST00000288602', variant_allele: 'G', hgvsc: 'ENST00000288602.6:c.1799T>C', consequence_terms: ['splice_donor_variant'] },
          { transcript_id: 'ENST00000288602', variant_allele: 'T', hgvsp: 'ENSP00000288602.6:p.Val600Glu', hgvsc: 'ENST00000288602.6:c.1799T>A', consequence_terms: ['missense_variant'] },
        ],
      }),
    );
    const a = await annotate({ variant: 'rs113488022', genome_build: 'GRCh37' }, {}, fetch);
    // The chromosome as §4 reads it, without upstream's chr prefix.
    expect(a.candidates?.map((c) => [c.input, c.chromosome, c.protein_change, c.consequence])).toEqual([
      ['7,140453136,140453136,A,C', '7', null, null],
      ['7,140453136,140453136,A,G', '7', null, 'splice_donor_variant'],
      ['7,140453136,140453136,A,T', '7', 'p.V600E', 'missense_variant'],
    ]);
    expect(a.warnings[0]).toContain(
      '7,140453136,140453136,A,C (no consequence reported), 7,140453136,140453136,A,G (c.1799T>C, splice_donor_variant), 7,140453136,140453136,A,T (p.V600E)',
    );
  });

  const isCanonical = (url: string) => new URL(url).pathname.startsWith('/ensembl/canonical-transcript/');

  it("resolves a gene and protein change on the selected isoform's protein, in three-letter codes (B3, I2)", async () => {
    const genomicLocation = { chromosome: '1', start: 100, end: 100, referenceAllele: 'C', variantAllele: 'A' };
    const { fetch, urls } = fake((url) =>
      isCanonical(url)
        ? { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }
        : {
            successfully_annotated: true,
            annotation_summary: { genomicLocation, transcriptConsequenceSummary: { transcriptId: 'ENST1', hugoGeneSymbol: 'G', hgvspShort: 'p.V600E' } },
          },
    );
    const a = await annotate({ variant: 'G V600E', isoform_source: 'mskcc' }, {}, fetch);
    expect(a.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true, transcript_id: 'ENST1' });
    const annotation = new URL(urls.find((u) => u.includes('/annotation/'))!);
    expect(decodeURIComponent(annotation.pathname)).toBe('/annotation/ENSP1:p.Val600Glu');
    expect(annotation.searchParams.get('isoformOverrideSource')).toBe('mskcc');
    // I5: the HGVS-g built from the location is verified by annotating it.
    expect(a.variant.hgvsg).toBe('1:g.100C>A');
    expect(urls.map((u) => decodeURIComponent(new URL(u).pathname))).toContain('/annotation/1:g.100C>A');
    // A8: the reference request (same path, uniprot) gets the same change here, so there is no warning.
    expect(a.warnings).toEqual([]);
  });

  it('fails rather than report a transcript other than the one the change was resolved on (I2)', async () => {
    const { fetch } = fake((url) =>
      isCanonical(url)
        ? { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }
        : { successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST2', hugoGeneSymbol: 'G', hgvspShort: 'p.V600E' } } },
    );
    const e = await failure(annotate({ variant: 'G V600E' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toBe('Upstream annotated G p.V600E on ENST2, not on ENST1, the mskcc transcript it was resolved on, so the result is not reported.');
  });

  it('accepts the resolved transcript with a version (I2)', async () => {
    const { fetch } = fake((url) =>
      isCanonical(url)
        ? { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }
        : { successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1.4', hugoGeneSymbol: 'G', hgvspShort: 'p.V600E' } } },
    );
    expect((await annotate({ variant: 'G V600E' }, {}, fetch)).provenance.transcript_id).toBe('ENST1.4');
  });

  /** A fake upstream for a gene and change that the transcript can't resolve, with `/search` results and per-HGVS-g annotations. */
  function searchFake(results: unknown[], rows: Record<string, Record<string, unknown>>) {
    return fake((url) => {
      const u = new URL(url);
      if (isCanonical(url)) return { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] };
      if (u.pathname === '/search') return [{ queryType: 'GENE_HGVSPSHORT', results }];
      const id = decodeURIComponent(u.pathname.slice('/annotation/'.length));
      const row = rows[id];
      if (row === undefined) return { successfully_annotated: false, errorMessage: 'Could not uniquely determine nucleotide change' };
      // A row's `body` key holds blocks beside annotation_summary (e.g. mutation_assessor); the rest is its summary.
      // `summaries` adds rows for other transcripts (A7).
      const { body = {}, summaries = [], ...fields } = row as { body?: Record<string, unknown>; summaries?: unknown[] };
      const summary = { transcriptId: 'ENST1', hugoGeneSymbol: 'G', hgvspShort: 'p.Q61H', hgvsp: 'p.Gln61His', ...fields };
      const location = { chromosome: '1', start: Number(/g\.(\d+)/.exec(id)?.[1]), referenceAllele: 'C', variantAllele: id.slice(-1) };
      return { successfully_annotated: true, ...body, annotation_summary: { genomicLocation: location, transcriptConsequenceSummary: summary, transcriptConsequenceSummaries: [summary, ...summaries] } };
    });
  }
  const hit = (variant: string | null, hgvsp = ['ENSP1.2:p.Gln61His']) => ({ variant, hgvsp });

  it('annotates the one candidate search leaves, with a warning, after filtering its results (I3)', async () => {
    const { fetch, urls } = searchFake(
      [
        hit(null), // no ID
        hit('NC_000001.11:g.100C>A'), // not genomic HGVS in §4's format
        hit('chr1:g.100C>A'), // normalized to 1:g.100C>A
        hit('CHR1:g.100C>A'), // a duplicate once normalized
        hit('1:g.100_101delinsAA'), // dropped: an SNV remains
        hit('1:g.200C>T', ['ENSP2.1:p.Gln61His']), // another protein
        hit('1:g.300C>G', ['ENSP1.2:p.Gln61Arg']), // another change
      ],
      { '1:g.100C>A': { hgvsc: 'ENST1.2:c.183C>A' } },
    );
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.status).toBe('annotated');
    expect(a.transcript.hgvsc).toBe('ENST1.2:c.183C>A');
    expect(a.warnings[0]).toBe("Upstream couldn't resolve G p.Q61H on ENST1 directly, so the genomic variant was found with Genome Nexus search: 1:g.100C>A.");
    const search = new URL(urls.find((u) => new URL(u).pathname === '/search') ?? '');
    expect(search.searchParams.get('keyword')).toBe('G p.Q61H');
  });

  it('keeps a multi-nucleotide candidate when search gives no SNV (I3)', async () => {
    const { fetch } = searchFake([hit('1:g.100_101delinsAA')], { '1:g.100_101delinsAA': {} });
    const a = await annotate({ variant: 'G p.Gln61His', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.warnings[0]).toContain('found with Genome Nexus search: 1:g.100_101delinsAA.');
  });

  // #143: I3 keeps the candidates that cause the change before it prefers SNVs. Faked: no live keyword was found
  // whose search gives an SNV causing another change beside a longer change causing the queried one (30 "GENE p.X123Y"
  // keywords probed live on each build, stops and multi-nucleotide changes among them, on 2026-12-15).
  const stop = { hgvspShort: 'p.Q61*', hgvsp: 'p.Gln61Ter' };
  it('annotates a deletion that causes the change when the only SNV search gives causes another (I3, #143)', async () => {
    const { fetch } = searchFake([hit('1:g.100C>A', ['ENSP1.2:p.Gln61Lys']), hit('1:g.99_100del', ['ENSP1.2:p.Gln61Ter'])], { '1:g.99_100del': stop });
    const a = await annotate({ variant: 'G Q61*', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.status).toBe('annotated');
    expect(a.warnings[0]).toBe("Upstream couldn't resolve G p.Q61* on ENST1 directly, so the genomic variant was found with Genome Nexus search: 1:g.99_100del.");
  });

  it('leaves out a deletion that causes the change when an SNV causes it too, and gives NOT_FOUND when neither does (I3, #143)', async () => {
    const both = searchFake([hit('1:g.100C>T', ['ENSP1.2:p.Gln61Ter']), hit('1:g.99_100del', ['ENSP1.2:p.Gln61Ter'])], { '1:g.100C>T': stop, '1:g.99_100del': stop });
    const a = await annotate({ variant: 'G Q61*', genome_build: 'GRCh37' }, {}, both.fetch);
    expect(a.warnings[0]).toContain('found with Genome Nexus search: 1:g.100C>T.');
    expect(both.urls.some((u) => decodeURIComponent(u).includes('g.99_100del'))).toBe(false);
    const neither = searchFake([hit('1:g.100C>A', ['ENSP1.2:p.Gln61Lys']), hit('1:g.99_100del', ['ENSP2.1:p.Gln61Ter'])], {});
    const e = await failure(annotate({ variant: 'G Q61*' }, {}, neither.fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain('its search found no genomic variant that causes p.Q61* on ENSP1');
  });

  it('does not search after a reference mismatch, or for a change other than a substitution (I3)', async () => {
    const mismatch = fake((url) =>
      isCanonical(url)
        ? { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G'] }
        : { successfully_annotated: false, errorMessage: 'Sequence translated from reference (V) does not match input sequence (A)' },
    );
    expect((await failure(annotate({ variant: 'G A600E' }, {}, mismatch.fetch))).code).toBe('REF_MISMATCH');
    const other = searchFake([], {});
    expect((await failure(annotate({ variant: 'G Q61fs' }, {}, other.fetch))).message).toContain('Check the change and upstream');
    expect([...mismatch.urls, ...other.urls].some((u) => new URL(u).pathname === '/search')).toBe(false);
  });

  it('gives null, or unavailable, for what the candidates do not share (I4)', async () => {
    const { fetch, urls } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], {
      '1:g.100C>A': { hgvsc: 'ENST1:c.183C>A', consequenceTerms: 'missense_variant', siftPrediction: 'deleterious', siftScore: 0 },
      '1:g.100C>G': { hgvsc: 'ENST1:c.183C>G', consequenceTerms: 'missense_variant,splice_region_variant', siftPrediction: 'deleterious', siftScore: 0 },
    });
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37', include: ['population_frequency'], transcripts: 'all' }, {}, fetch);
    expect(a.status).toBe('needs_disambiguation');
    expect(a.candidates?.map((c) => [c.hgvsg, c.alt, c.hgvsc])).toEqual([
      ['1:g.100C>A', 'A', 'ENST1:c.183C>A'],
      ['1:g.100C>G', 'G', 'ENST1:c.183C>G'],
    ]);
    expect(a.transcript).toMatchObject({ protein_change: 'p.Q61H', consequence: null, hgvsc: null });
    expect(a.predictions.sift).toEqual({ score: 0, prediction: 'deleterious' });
    expect(a.enrichments).toBeUndefined();
    // A7: one row per transcript, null where the candidates differ (consequence).
    expect(a.transcripts).toEqual([{ transcript_id: 'ENST1', protein_change: 'p.Q61H', consequence: null, selected: true }]);
    // A8 doesn't apply to a needs_disambiguation row: no uniprot request.
    expect(urls.some((u) => new URL(u).searchParams.get('isoformOverrideSource') === 'uniprot')).toBe(false);
  });

  it('sorts candidates by position, and gives alleles only at a shared position (I4)', async () => {
    const { fetch } = searchFake([hit('1:g.100C>A'), hit('1:g.99C>A')], { '1:g.100C>A': {}, '1:g.99C>A': {} });
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.candidates?.map((c) => c.hgvsg)).toEqual(['1:g.99C>A', '1:g.100C>A']);
    expect(a.variant).toMatchObject({ chromosome: '1', start: null, ref: null, alt: null });
  });

  it('gives an enrichment the candidates disagree on as unavailable, and leaves its source out (I4, E2)', async () => {
    const ma = (score: number) => ({ body: { mutation_assessor: { hgvspShort: 'p.Q61H', functionalImpactScore: score, functionalImpactPrediction: 'high' } } });
    const { fetch } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], { '1:g.100C>A': ma(4.1), '1:g.100C>G': ma(3.9) });
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37', include: ['mutation_assessor'], transcripts: 'all' }, {}, fetch);
    expect(a.enrichments?.mutation_assessor).toEqual({ status: 'unavailable' });
    expect(a.warnings).toContain("The candidates' mutation_assessor results differ, so they are unavailable here; annotate one candidate for them.");
    expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('Mutation Assessor');
    // A7: rows that agree are given.
    expect(a.transcripts).toEqual([{ transcript_id: 'ENST1', protein_change: 'p.Q61H', consequence: null, selected: true }]);
  });

  it('leaves out a candidate upstream annotates as another change, with a warning, and annotates the one left (I3, F21)', async () => {
    const { fetch } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], { '1:g.100C>A': {}, '1:g.100C>G': { hgvspShort: 'p.Q61D', hgvsp: 'p.Gln61Asp' } });
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.status).toBe('annotated');
    expect(a.warnings[0]).toContain('found with Genome Nexus search: 1:g.100C>A.');
    expect(a.warnings[1]).toBe('Search also gave 1:g.100C>G, which upstream annotates as p.Q61D on ENST1, so it is left out.');
  });

  it('returns NOT_FOUND when upstream annotates no candidate as the change (I3, F21)', async () => {
    const other = { hgvspShort: 'p.Q61D', hgvsp: 'p.Gln61Asp' };
    const { fetch } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], { '1:g.100C>A': other, '1:g.100C>G': { transcriptId: 'ENST9' } });
    const e = await failure(annotate({ variant: 'G Q61H', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain('none is annotated as p.Q61H on it: 1:g.100C>A, which upstream annotates as p.Q61D on ENST1; 1:g.100C>G, which upstream annotates as p.Q61H on ENST9.');
  });

  it('fails the call, rather than drop a candidate, when one fails upstream (I4)', async () => {
    const { fetch: inner } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], { '1:g.100C>A': {}, '1:g.100C>G': {} });
    const fetch: FetchLike = (url, init) =>
      decodeURIComponent(url).includes('/annotation/1:g.100C>G') ? Promise.resolve(new Response('', { status: 500 })) : inner(url, init);
    const e = await failure(annotate({ variant: 'G Q61H', genome_build: 'GRCh37', include: ['clinvar'] }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
  });

  it('leaves out transcripts "all" when the candidates give different transcripts (I4, A7)', async () => {
    const extra = { summaries: [{ transcriptId: 'ENST2', hgvspShort: 'p.Q20H', hgvsp: 'p.Gln20His' }] };
    const { fetch } = searchFake([hit('1:g.100C>A'), hit('1:g.100C>G')], { '1:g.100C>A': extra, '1:g.100C>G': {} });
    const a = await annotate({ variant: 'G Q61H', genome_build: 'GRCh37', transcripts: 'all' }, {}, fetch);
    expect(a.transcripts).toBeUndefined();
    expect(a.warnings).toContain('The candidates give different transcripts, so transcripts "all" is not given; annotate one candidate for it.');
  });

  it('returns NOT_FOUND when search leaves no candidate (I3)', async () => {
    const { fetch } = searchFake([hit('1:g.100C>A', ['ENSP1:p.Gln61Arg'])], {});
    const e = await failure(annotate({ variant: 'G Q61H' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain('its search found no genomic variant that causes p.Q61H on ENSP1');
  });

  it('reads only a JSON "not found: <symbol>" 404 as an unknown gene (I7)', async () => {
    const fetch: FetchLike = (url) =>
      Promise.resolve(isCanonical(url) ? new Response('', { status: 404 }) : new Response('{}', { status: 200 }));
    expect((await failure(annotate({ variant: 'G V600E' }, {}, fetch))).code).toBe('UPSTREAM_ERROR');
  });

  it('returns NOT_FOUND for a protein change on a transcript with no protein, saying what to give instead (I2, E4)', async () => {
    const { fetch, urls } = fake(() => ({ transcriptId: 'ENST1', proteinId: null, hugoSymbols: ['G'] }));
    const e = await failure(annotate({ variant: 'G V600E' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(
      "The mskcc transcript of G on GRCh37, ENST1, has no protein, so p.V600E can't be resolved on it. Give the variant by its genomic position instead (genomic HGVS or chromosome,start,end,ref,alt), with genome_build.",
    );
    expect(urls.some((u) => u.includes('/annotation/'))).toBe(false);
  });

  it.each([
    ['transcript', { transcriptId: 'ENST1/../x', proteinId: 'ENSP1' }],
    ['protein', { transcriptId: 'ENST1', proteinId: 'ENSP1&x=1' }],
  ])("fails with UPSTREAM_ERROR, sending no annotation request, when upstream's %s ID isn't an Ensembl one (X1)", async (_, ids) => {
    // Faked: recorded IDs are all ENST or ENSP and 11 digits; one with '/' or '&' can't be made to come back on demand.
    for (const variant of ['G V600E', 'G c.1799T>A']) {
      const { fetch, urls } = fake(() => ({ ...ids, hugoSymbols: ['G'] }));
      const e = await failure(annotate({ variant, genome_build: 'GRCh37' }, {}, fetch));
      expect([variant, e.code, e.message]).toEqual([variant, 'UPSTREAM_ERROR', 'Genome Nexus (GRCh37) gave no usable mskcc transcript for gene G. Try again later.']);
      expect(urls.some((u) => u.includes('/annotation/'))).toBe(false);
    }
  });

  it("puts the asked-for symbol, not upstream's, in the search keyword when upstream's isn't a gene symbol (I3, X1)", async () => {
    // Faked: recorded symbols hold letters, digits, '.' and '-' (AC000111.3); one with '&' or a space can't be made to come back on demand.
    const { fetch, urls } = fake((url) => {
      const u = new URL(url);
      if (isCanonical(url)) return { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['G&keyword=x y'] };
      if (u.pathname === '/search') return [{ queryType: 'GENE_HGVSPSHORT', results: [] }];
      return { successfully_annotated: false, errorMessage: 'Could not uniquely determine nucleotide change' };
    });
    await failure(annotate({ variant: 'G Q61H' }, {}, fetch));
    const search = urls.map((u) => new URL(u)).find((u) => u.pathname === '/search');
    expect(search?.searchParams.get('keyword')).toBe('G p.Q61H');
  });

  it("puts upstream's clone-based name, as upstream records them (AC000111.3), in the search keyword (I3, X1)", async () => {
    const { fetch, urls } = fake((url) => {
      const u = new URL(url);
      if (isCanonical(url)) return { transcriptId: 'ENST1', proteinId: 'ENSP1', hugoSymbols: ['AC000111.3'] };
      if (u.pathname === '/search') return [{ queryType: 'GENE_HGVSPSHORT', results: [] }];
      return { successfully_annotated: false, errorMessage: 'Could not uniquely determine nucleotide change' };
    });
    await failure(annotate({ variant: 'G Q61H' }, {}, fetch));
    const search = urls.map((u) => new URL(u)).find((u) => u.pathname === '/search');
    expect(search?.searchParams.get('keyword')).toBe('AC000111.3 p.Q61H');
  });

  it('refuses invalid input (I1)', async () => {
    const { fetch, urls } = fake(() => ({}));
    expect((await failure(annotate({ variant: 'not a variant', genome_build: 'GRCh37' }, {}, fetch))).code).toBe('INVALID_INPUT');
    expect(urls).toEqual([]);
  });

  it('maps an unknown upstream error to UPSTREAM_ERROR, quoting it sanitized (E7, X3, X4)', async () => {
    const { fetch } = fake(() => ({ successfully_annotated: false, errorMessage: 'Something\u0007 odd' }));
    const e = await failure(annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('could not annotate 7:g.140453136A>T');
    expect(e.details.upstreamText).toBe('Something odd');
  });

  it('does not check a disabled other build after a reference mismatch (B6, B9)', async () => {
    const { fetch, urls } = fake(() => ({ successfully_annotated: false, errorMessage: 'Reference allele extracted from 7:1-1 (T) does not match given reference allele (A)' }));
    const e = await failure(annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, fetch));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain('GRCh38 is turned off');
    expect(urls.every((u) => u.startsWith('https://www.genomenexus.org/'))).toBe(true);
  });

  it("maps upstream's other mismatch wording, used for deletions and dups that give bases (B6, E7)", async () => {
    // Live wording on both builds for 7,140453136,140453137,CC,- and 7:g.140453136_140453137delCC.
    const errorMessage = 'Reference allele extracted from response (AC) does not match given reference allele (CC)';
    const { fetch, urls } = fake(() => ({ successfully_annotated: false, errorMessage }));
    const e = await failure(annotate({ variant: '7,140453136,140453137,CC,-', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain("doesn't match GRCh38 either");
    expect(urls.filter((u) => u.includes('/annotation/genomic/')).map((u) => new URL(u).host)).toEqual([
      'www.genomenexus.org',
      'grch38.genomenexus.org',
    ]);
  });

  it('says when the other build does not match either (B6)', async () => {
    const { fetch, urls } = fake(() => ({ successfully_annotated: false, errorMessage: 'Reference allele extracted from 7:1-1 (T) does not match given reference allele (A)' }));
    const e = await failure(annotate({ variant: '7,1,1,A,T', genome_build: 'GRCh38' }, {}, fetch));
    expect(e.message).toContain("doesn't match GRCh37 either");
    expect(urls.filter((u) => u.includes('/annotation/genomic/7%2C1%2C1%2CA%2CT')).map((u) => new URL(u).host)).toEqual([
      'grch38.genomenexus.org',
      'www.genomenexus.org',
    ]);
  });

  it('asks the other build for the summary only, whatever include asks for (B6)', async () => {
    const { fetch, urls } = fake(() => ({ successfully_annotated: false, errorMessage: 'Reference allele extracted from 7:1-1 (T) does not match given reference allele (A)' }));
    await failure(annotate({ variant: '7,1,1,A,T', genome_build: 'GRCh38', include: ['clinvar'] }, {}, fetch));
    const fields = urls.filter((u) => u.includes('/annotation/genomic/')).map((u) => new URL(u).searchParams.get('fields'));
    expect(fields).toEqual(['annotation_summary,clinvar', 'annotation_summary']);
  });

  it('times out the call if the deadline passes during the diagnostic call (B6, E5b)', async () => {
    const mismatch = { successfully_annotated: false, errorMessage: 'Reference allele extracted from 7:1-1 (T) does not match given reference allele (A)' };
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/version') return Promise.resolve(new Response('{}', { status: 200 }));
      if (u.host === 'www.genomenexus.org') return Promise.resolve(new Response(JSON.stringify(mismatch), { status: 200 }));
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
    };
    const { client, config } = setup({}, fetch);
    const e = await failure(annotateVariant(client, config, { variant: '7:g.1A>T', genome_build: 'GRCh37' }, callDeadline(100)));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(e.details).toMatchObject({ build: 'GRCh37', buildDefaulted: false });
  });

  it("reports no Entrez gene ID when the annotation's entrezGeneId isn't one (#136)", async () => {
    // Faked: a search of every recorded fixture found no entrezGeneId that isn't digits, so BRAF's recording is given "NaN".
    const a = await annotate({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' }, {}, entrezAs('NaN'));
    expect(a.gene).toEqual({ symbol: 'BRAF', entrez_id: null });
    expect(a.transcript.transcript_id).toBe('ENST00000288602');
  });

  it('drops fields it does not declare and gives nulls for missing ones (X2)', async () => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      hgvsg: '1:g.1A>T',
      colocatedVariants: [{ dbSnpId: 'COSV1' }],
      annotation_summary: { genomicLocation: { chromosome: '1', start: 1 }, extra: 'x' },
    }));
    const a = await annotate({ variant: '1:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(JSON.stringify(a)).not.toContain('COSV');
    expect(a.transcript.transcript_id).toBeNull();
    expect(a.variant.end).toBeNull();
    expect(a.warnings.join(' ')).toContain('no transcript-level fields');
    expect(a.oncokb_link).toBeUndefined();
    expect(a.provenance.genome_nexus_version).toBe('9.9');
  });

  it.each(['p.V600=', 'p.M1?'])('gives no OncoKB link for %s, which changes no amino acid it can name (A9)', async (short) => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: {
        transcriptConsequenceSummary: { transcriptId: 'ENST00000288602', hugoGeneSymbol: 'BRAF', hgvspShort: short, hgvsp: 'p.X' },
      },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.transcript.protein_change).toBe(short);
    expect(a.oncokb_link).toBeUndefined();
  });

  it('returns long alleles whole, and drops values that are not alleles (A1, X3)', async () => {
    const long = 'A'.repeat(1001);
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { genomicLocation: { referenceAllele: long, variantAllele: '-\u0007' } },
    }));
    const a = await annotate({ variant: '17:g.7577000_7578000del', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.variant.ref).toBe(long);
    expect(a.variant.alt).toBeNull();
  });

  /** An annotation whose summary depends on the isoform source in the URL. */
  const byIsoform = (changes: Record<string, string | null>) => (url: string) => {
    const source = new URL(url).searchParams.get('isoformOverrideSource') ?? '';
    const change = changes[source];
    if (change === undefined) throw new Error(`unexpected isoform source ${source}`);
    return {
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: `ENST-${source}`, hugoGeneSymbol: 'G', hgvspShort: change, hgvsp: change === null ? null : 'p.X' } },
    };
  };

  it('says no Mutation Assessor score, with no warning, for a nonsense change whose numbering differs (A3, A4, Q6)', async () => {
    const nonsense = fake((url: string) => {
      const body = byIsoform({ uniprot: 'p.R643*', mskcc: 'p.R603*' })(url);
      const summary = { ...body.annotation_summary.transcriptConsequenceSummary, variantClassification: 'Nonsense_Mutation' };
      return { ...body, annotation_summary: { transcriptConsequenceSummary: summary } };
    });
    const b = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', isoform_source: 'uniprot', include: ['mutation_assessor'] }, {}, nonsense.fetch);
    expect(b.enrichments).toEqual({ mutation_assessor: { status: 'none_found' } });
    expect(b.warnings.join(' ')).toContain('Protein numbering differs');
    expect(b.warnings.join(' ')).not.toContain('Mutation Assessor');
  });

  it('asks for the mskcc transcript when uniprot is selected, and shows both changes (A8)', async () => {
    const { fetch, urls } = fake(byIsoform({ uniprot: 'p.V640E', mskcc: 'p.V600E' }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot' }, {}, fetch);
    expect(a.warnings).toEqual([
      'Protein numbering differs between isoforms: p.V640E on ENST-uniprot (uniprot) is p.V600E on ENST-mskcc (mskcc). Use the protein change that matches the transcript your source uses.',
    ]);
    expect(urls.map((u) => new URL(u).searchParams.get('isoformOverrideSource')).filter(Boolean)).toEqual(['uniprot', 'mskcc']);
  });

  it('gives no A8 warning when only one transcript has a protein change (A8)', async () => {
    const { fetch } = fake(byIsoform({ mskcc: 'p.V600E', uniprot: null }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.warnings).toEqual([]);
  });

  it('skips the reference request when the selected transcript has no protein change (A8)', async () => {
    const { fetch, urls } = fake(byIsoform({ mskcc: null }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.warnings).toEqual([]);
    expect(urls.filter((u) => new URL(u).pathname !== '/version')).toHaveLength(1);
  });

  it.each([
    ['fails', () => Promise.resolve(new Response('', { status: 500 })), 'that request failed'],
    ['is not annotated', () => Promise.resolve(new Response(JSON.stringify({ successfully_annotated: false }), { status: 200 })), 'that request failed'],
    ['is rate limited', () => Promise.resolve(new Response('', { status: 429 })), 'that request failed'],
  ])('returns the annotation, unchecked, when the reference request %s (A8)', async (_, reference, why) => {
    const selected = byIsoform({ mskcc: 'p.V600E' });
    const fetch: FetchLike = (url) => {
      const u = new URL(url);
      if (u.pathname === '/version') return Promise.resolve(new Response('{}', { status: 200 }));
      if (u.searchParams.get('isoformOverrideSource') === 'uniprot') return reference();
      return Promise.resolve(new Response(JSON.stringify(selected(url)), { status: 200 }));
    };
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.warnings).toEqual([`Protein numbering wasn't checked against the uniprot transcript (upstream's default): ${why}.`]);
  });

  it('returns the annotation, unchecked, when the reference request times out with call time left (A8, E5)', async () => {
    const selected = byIsoform({ mskcc: 'p.V600E' });
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/version') return Promise.resolve(new Response('{}', { status: 200 }));
      if (u.searchParams.get('isoformOverrideSource') === 'uniprot') {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      }
      return Promise.resolve(new Response(JSON.stringify(selected(url)), { status: 200 }));
    };
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '50' }, fetch);
    expect(a.warnings).toEqual(["Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request didn't finish in time."]);
  });

  it('warns, naming the other gene, when the reference transcript is in another gene (A8)', async () => {
    const { fetch } = fake((url) => {
      const source = new URL(url).searchParams.get('isoformOverrideSource');
      const gene = source === 'mskcc' ? 'A' : 'B';
      return { successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: `ENST-${gene}`, hugoGeneSymbol: gene, hgvspShort: `p.V${source === 'mskcc' ? 1 : 2}E`, hgvsp: 'p.X' } } };
    });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.warnings).toEqual([
      'Protein change differs between isoform sources: p.V1E on ENST-A (mskcc) is p.V2E on ENST-B, in gene B (uniprot). The two isoform sources pick transcripts in different genes; use the gene and protein change that match your source.',
    ]);
  });

  it('calls a change that is not only renumbered a different protein change (A8)', async () => {
    const { fetch } = fake(byIsoform({ mskcc: 'p.R273H', uniprot: 'p.X126_splice' }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.warnings).toEqual([
      'Protein change differs between isoforms: p.R273H on ENST-mskcc (mskcc) is p.X126_splice on ENST-uniprot (uniprot). Use the protein change that matches the transcript your source uses.',
    ]);
  });

  it('does not let a slow /version hold up the reference request (A8, E5b)', async () => {
    const selected = byIsoform({ mskcc: 'p.V600E', uniprot: 'p.V640E' });
    const sources: string[] = [];
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/version') {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      }
      sources.push(u.searchParams.get('isoformOverrideSource') ?? '');
      return Promise.resolve(new Response(JSON.stringify(selected(url)), { status: 200 }));
    };
    const pending = annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    await new Promise((r) => setTimeout(r, 200));
    expect(sources).toEqual(['mskcc', 'uniprot']);
    expect((await pending).warnings.join(' ')).toContain('Protein numbering differs');
  }, 15_000);

  it('returns the annotation, unchecked, when the deadline passes during the reference request (A8, E5b)', async () => {
    const selected = byIsoform({ mskcc: 'p.V600E' });
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/version') return Promise.resolve(new Response('{}', { status: 200 }));
      if (u.searchParams.get('isoformOverrideSource') === 'uniprot') {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      }
      return Promise.resolve(new Response(JSON.stringify(selected(url)), { status: 200 }));
    };
    const { client, config } = setup({}, fetch);
    const a = await annotateVariant(client, config, { variant: '7:g.1A>T', genome_build: 'GRCh37' }, callDeadline(100));
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.warnings).toEqual(["Protein numbering wasn't checked against the uniprot transcript (upstream's default): that request didn't finish in time."]);
  });

  const withEnrichment = (extra: Record<string, unknown>) =>
    fake(() => ({ successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1' } }, ...extra }));

  it('says when ClinVar has no record, with no note (A3)', async () => {
    const { fetch, urls } = withEnrichment({ clinvar: { annotation: null } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['clinvar'] }, {}, fetch);
    expect(a.enrichments).toEqual({ clinvar: { status: 'none_found' } });
    expect(new URL(urls.find((u) => u.includes('/annotation/'))!).searchParams.get('fields')).toBe('annotation_summary,clinvar');
  });

  it('returns a ClinVar ID that is not all digits, cleaned, with no link (A3, X3)', async () => {
    const { fetch } = withEnrichment({ clinvar: { annotation: { clinvarId: 'VCV\u0007000013961', clinicalSignificance: 'Benign', conflictingClinicalSignificance: 'x'.repeat(600) } } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['clinvar'] }, {}, fetch);
    const c = a.enrichments?.clinvar;
    expect(c).toMatchObject({ status: 'found', variation_id: 'VCV 000013961', note: expect.stringMatching(/^Review status and condition names aren't returned; look them up on ClinVar\. .*not somatic oncogenicity\.$/) });
    expect(c).not.toHaveProperty('link');
    if (c?.status === 'found') expect(Array.from(c.conflicting_classifications ?? '')).toHaveLength(500);
  });

  it('lists each hotspot once, though upstream repeats it per transcript (A3)', async () => {
    const hit = { transcriptId: 'ENST1', residue: 'V600', type: 'single residue', tumorCount: 897 };
    const { fetch } = withEnrichment({ hotspots: { annotation: [[hit], [hit], []] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots', 'hotspots'] }, {}, fetch);
    expect(a.enrichments).toEqual({
      hotspots: { status: 'found', hits: [{ transcript_id: 'ENST1', residue: 'V600', type: 'single residue', tumor_count: 897, version: null }] },
    });
    expect(a.warnings).toEqual([]);
  });

  it('counts a PTM only on the selected transcript, at the variant\'s position and reference residue (A3)', async () => {
    const ptm = (position: number, ids: string[], sequence: string) => ({ position, ensemblTranscriptIds: ids, sequence, type: 'Phosphorylation', uniprotAccession: 'P1', pubmedIds: ['1', 'x'] });
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', hgvsc: 'ENST1.2:c.29C>T', proteinPosition: { start: 10, end: 10 }, aminoAcidRef: 'T' } },
      ptms: {
        annotation: [
          [
            ptm(10, ['ENST1.2'], 'AAAAAAAAAATAAAAAAAAAA'),
            ptm(10, ['ENST1.2'], 'AAAAAAAAAATAAAAAAAAAA'),
            ptm(10, ['ENST2.1'], 'AAAAAAAAAATAAAAAAAAAA'),
            ptm(10, ['ENST1.3'], 'AAAAAAAAAATAAAAAAAAAA'),
            ptm(11, ['ENST1.2'], 'AAAAAAAAAATAAAAAAAAAA'),
            ptm(10, ['ENST1.2'], 'AAAAAAAAAASAAAAAAAAAA'),
          ],
        ],
      },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['ptms'] }, {}, fetch);
    expect(a.enrichments).toEqual({ ptms: { status: 'found', ptms: [{ type: 'Phosphorylation', position: 10, uniprot_accession: 'P1', pubmed_ids: ['1'] }] } });
  });

  it('reports PTMs mapped only to another version of the selected transcript as unavailable, and says why (A3, A4)', async () => {
    const ptm = { position: 10, ensemblTranscriptIds: ['ENST1.6'], sequence: 'AAAAAAAAAATAAAAAAAAAA', type: 'Phosphorylation', pubmedIds: ['1'] };
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', hgvsc: 'ENST1.11:c.29C>T', proteinPosition: { start: 10, end: 10 }, aminoAcidRef: 'T' } },
      ptms: { annotation: [[ptm]] },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['ptms'] }, {}, fetch);
    expect(a.enrichments).toEqual({ ptms: { status: 'unavailable' } });
    expect(a.warnings.join(' ')).toContain('Upstream maps this protein\'s PTMs to ENST1.6, not the selected ENST1.11');
  });

  it('reports PTMs as unavailable when upstream sends no block for a coding variant (A3, A4)', async () => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', proteinPosition: { start: 10, end: 10 }, aminoAcidRef: 'T' } },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['ptms'] }, {}, fetch);
    expect(a.enrichments).toEqual({ ptms: { status: 'unavailable' } });
    expect(a.warnings).toContain('Upstream sent no PTM data for this call, so it is unavailable here; that does not mean there is no record.');
  });

  it('matches no versioned PTM when the selected transcript\'s version is unknown, and none for an insertion (A3)', async () => {
    const ptm = { position: 10, ensemblTranscriptIds: ['ENST1.6'], sequence: 'AAAAAAAAAATAAAAAAAAAA', type: 'Phosphorylation' };
    const summary = (aminoAcidRef: string) => ({ transcriptId: 'ENST1', proteinPosition: { start: 10, end: 10 }, aminoAcidRef });
    const noVersion = fake(() => ({ successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: summary('T') }, ptms: { annotation: [[ptm]] } }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['ptms'] }, {}, noVersion.fetch);
    expect(a.enrichments).toEqual({ ptms: { status: 'unavailable' } });
    expect(a.warnings.join(' ')).toContain('Upstream maps this protein\'s PTMs to ENST1.6, not the selected ENST1');
    const unversioned = { ...ptm, ensemblTranscriptIds: ['ENST1'] };
    const insertion = fake(() => ({ successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: summary('-') }, ptms: { annotation: [[unversioned]] } }));
    const b = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['ptms'] }, {}, insertion.fetch);
    expect(b.enrichments).toEqual({ ptms: { status: 'none_found' } });
  });

  it('gives gnomAD genome frequencies as well as exome ones (A3)', async () => {
    const freq = (af: number) => ({ alleleFrequency: { af }, alleleCount: { ac: 2 }, alleleNumber: { an: 100 } });
    const { fetch } = withEnrichment({ my_variant_info: { annotation: { gnomadExome: freq(0.01), gnomadGenome: freq(0.02) } } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['population_frequency'] }, {}, fetch);
    expect(a.enrichments?.population_frequency).toEqual({
      status: 'found',
      gnomad_exome: { allele_frequency: 0.01, allele_count: 2, allele_number: 100 },
      gnomad_genome: { allele_frequency: 0.02, allele_count: 2, allele_number: 100 },
    });
  });

  it('matches each residue of a multi-residue variant at its own position, and drops PubMed IDs that aren\'t 1 to 9 digits (A3)', async () => {
    const ptm = (position: number, sequence: string) => ({ position, ensemblTranscriptIds: ['ENST1'], sequence, type: 'Acetylation', pubmedIds: ['12', '1234567890'] });
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', proteinPosition: { start: 10, end: 11 }, aminoAcidRef: 'VK' } },
      // K at 10 and V at 11 are in the reference, but not at those positions.
      ptms: { annotation: [[ptm(10, 'AAAAAAAAAAKAAAAAAAAAA'), ptm(11, 'AAAAAAAAAAKAAAAAAAAAA'), ptm(11, 'AAAAAAAAAAVAAAAAAAAAA')]] },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['ptms'] }, {}, fetch);
    expect(a.enrichments).toEqual({ ptms: { status: 'found', ptms: [{ type: 'Acetylation', position: 11, uniprot_accession: null, pubmed_ids: ['12'] }] } });
  });

  it('warns when Mutation Assessor scored a different protein change from the selected one (A3, E3)', async () => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', hgvspShort: 'p.T639I' } },
      mutation_assessor: { hgvspShort: 'p.T599I', functionalImpactScore: 3, functionalImpactPrediction: 'high' },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['mutation_assessor'] }, {}, fetch);
    expect(a.warnings.join(' ')).toContain("Mutation Assessor scored p.T599I, in its UniProt numbering, but the selected transcript's protein change is p.T639I");
  });

  it('says none found when upstream has no Mutation Assessor score or gnomAD record (A3)', async () => {
    const { fetch } = withEnrichment({ mutation_assessor: null, my_variant_info: { annotation: {} }, ptms: { annotation: [] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['mutation_assessor', 'population_frequency', 'ptms'] }, {}, fetch);
    expect(a.enrichments).toEqual({ population_frequency: { status: 'none_found' }, ptms: { status: 'none_found' }, mutation_assessor: { status: 'none_found' } });
  });

  it('reports an enrichment upstream sent no block for as unavailable, not "none found" (A3, A4)', async () => {
    const { fetch } = withEnrichment({});
    const include = ['clinvar', 'hotspots', 'population_frequency', 'ptms', 'mutation_assessor'] as const;
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: [...include] }, {}, fetch);
    // Upstream sends a ptms block whenever there is a transcript (#48). With no variant classification it
    // can't be told whether Mutation Assessor would score the change, so that's unavailable too.
    expect(a.enrichments).toEqual({
      clinvar: { status: 'unavailable' },
      hotspots: { status: 'unavailable' },
      population_frequency: { status: 'unavailable' },
      ptms: { status: 'unavailable' },
      mutation_assessor: { status: 'unavailable' },
    });
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP']);
    expect(a.warnings).toEqual([
      'Upstream sent no ClinVar data for this call, so it is unavailable here; that does not mean there is no record.',
      'Upstream sent no Cancer hotspot data for this call, so it is unavailable here; that does not mean there is no record.',
      'Upstream sent no gnomAD data for this call, so it is unavailable here; that does not mean there is no record.',
      'Upstream sent no PTM data for this call, so it is unavailable here; that does not mean there is no record.',
      'Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.',
    ]);
  });

  it('reports a missense change with no mutation_assessor block as unavailable, not "no score" (A4, Q6)', async () => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', hgvspShort: 'p.V600E', variantClassification: 'Missense_Mutation' } },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['mutation_assessor'] }, {}, fetch);
    expect(a.enrichments).toEqual({ mutation_assessor: { status: 'unavailable' } });
    expect(a.warnings).toContain('Upstream sent no Mutation Assessor data for this call, so it is unavailable here; that does not mean there is no record.');
  });

  it('gives none found for an empty ClinVar record (A3)', async () => {
    const { fetch } = withEnrichment({ clinvar: { annotation: {} } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['clinvar'] }, {}, fetch);
    expect(a.enrichments).toEqual({ clinvar: { status: 'none_found' } });
  });

  it('warns when a hotspot is keyed to another transcript than the selected one (A3, F13)', async () => {
    const { fetch } = withEnrichment({ hotspots: { annotation: [[{ transcriptId: 'ENST2', residue: 'V600', type: 'single residue', tumorCount: 1 }]] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.warnings).toEqual([
      "Hotspot residues use the numbering of the transcript each hit is keyed to (ENST2), which can differ from the selected transcript's protein change, notably on GRCh38.",
    ]);
  });

  it('warns that GRCh38 hotspot data can miss hits whenever none is found there (A3, F17)', async () => {
    const { fetch } = withEnrichment({ hotspots: { annotation: [[]] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments).toEqual({ hotspots: { status: 'none_found' } });
    expect(a.warnings.join(' ')).toContain('known to miss hotspots');
  });

  it('asks upstream for enrichments in a fixed order, whatever order include lists them in (A3)', async () => {
    const { fetch, urls } = withEnrichment({ clinvar: { annotation: null }, hotspots: { annotation: [[]] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots', 'clinvar', 'hotspots'] }, {}, fetch);
    expect(new URL(urls.find((u) => u.includes('/annotation/'))!).searchParams.get('fields')).toBe('annotation_summary,clinvar,hotspots');
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP', 'ClinVar', 'Cancer Hotspots', '3D Hotspots']);
  });

  it('warns about hotspot numbering on GRCh38 even on the selected transcript (A3, F17)', async () => {
    const { fetch } = withEnrichment({ hotspots: { annotation: [[{ transcriptId: 'ENST1', residue: 'V600', type: 'single residue', tumorCount: 1 }]] } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.warnings).toContain(
      "Hotspot residues use the numbering of the transcript each hit is keyed to (ENST1), which can differ from the selected transcript's protein change, notably on GRCh38.",
    );
  });

  it('lists SIFT and PolyPhen-2 only when they have a value, not for null fields (E2)', async () => {
    const { fetch } = fake(() => ({
      successfully_annotated: true,
      annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST1', siftScore: null, polyphenPrediction: null } },
    }));
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.provenance.data_sources.map((d) => d.source)).toEqual(['Ensembl VEP']);
  });

  it('gives each data source the version /version reports, or null (E2)', async () => {
    const version = {
      vep: { cache: { version: '116' } },
      annotationSourcesInfo: [{ id: 'sift', version: '6.2.1' }, { id: 'clinvar', version: '20260208' }],
    };
    const fetch: FetchLike = (url) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            new URL(url).pathname === '/version'
              ? version
              : {
                  successfully_annotated: true,
                  annotation_summary: { transcriptConsequenceSummary: { siftScore: 0, polyphenScore: 1, alphaMissense: { score: 0.9 } } },
                  clinvar: { annotation: null },
                },
          ),
          { status: 200 },
        ),
      );
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['clinvar'] }, {}, fetch);
    expect(a.provenance.data_sources.map((d) => [d.source, d.version])).toEqual([
      ['Ensembl VEP', 'cache 116'],
      ['SIFT', '6.2.1'],
      ['PolyPhen-2', null],
      ['AlphaMissense', null],
      ['ClinVar', '20260208'],
    ]);
    expect(a.provenance.data_sources.every((d) => d.licence_url.startsWith('https://'))).toBe(true);
  });

  it('says when checking the other build failed (B6)', async () => {
    const mismatch = { successfully_annotated: false, errorMessage: 'Reference allele extracted from 7:1-1 (T) does not match given reference allele (A)' };
    const fetch: FetchLike = (url) => {
      const u = new URL(url);
      if (u.pathname === '/version') return Promise.resolve(new Response('{}', { status: 200 }));
      return Promise.resolve(u.host === 'www.genomenexus.org' ? new Response(JSON.stringify(mismatch), { status: 200 }) : new Response('', { status: 500 }));
    };
    const e = await failure(annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain('Checking GRCh38 failed');
  });

  it('returns BUILD_UNAVAILABLE for a disabled build, naming it (B4, B9)', async () => {
    const { fetch, urls } = fake(() => ({}));
    const e = await failure(annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, fetch));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
    expect(e.details).toMatchObject({ build: 'GRCh38', buildDefaulted: false });
    expect(urls).toEqual([]);
  });

  it('does not let a slow /version hold up an annotation (E5b)', async () => {
    const fetch: FetchLike = (url, init) =>
      new URL(url).pathname === '/version'
        ? new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
        : Promise.resolve(new Response(JSON.stringify({ successfully_annotated: true, annotation_summary: {} }), { status: 200 }));
    const started = Date.now();
    const a = await annotate({ variant: '1:g.1A>T', genome_build: 'GRCh37' }, { GENOME_NEXUS_TIMEOUT_MS: '60000' }, fetch);
    expect(a.provenance.genome_nexus_version).toBeNull();
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 15_000);

  it('still annotates when /version fails', async () => {
    const fetch: FetchLike = (url) =>
      new URL(url).pathname === '/version'
        ? Promise.resolve(new Response('', { status: 500 }))
        : Promise.resolve(new Response(JSON.stringify({ successfully_annotated: true, annotation_summary: {} }), { status: 200 }));
    const a = await annotate({ variant: '1:g.1A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.provenance.genome_nexus_version).toBeNull();
  });
});

describe('gene and change input on recorded responses (T3.1)', () => {
  it('annotates BRAF V600E on the default build through the mskcc protein (B3, I2)', async () => {
    const a = await annotate({ variant: 'BRAF V600E' });
    expect(a.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true, transcript_id: 'ENST00000288602', isoform_source: 'mskcc' });
    expect(a.gene.symbol).toBe('BRAF');
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.variant).toMatchObject({ chromosome: '7', start: 140453136, ref: 'A', alt: 'T' });
    // Both isoform sources pick ENST00000288602 on GRCh37: no numbering warning.
    expect(a.warnings).toEqual([]);
  });

  it('annotates a gene and cDNA change through the transcript (I2)', async () => {
    const a = await annotate({ variant: 'BRAF c.1799T>A', genome_build: 'GRCh37' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000288602', protein_change: 'p.V600E' });
    expect(a.variant).toMatchObject({ start: 140453136, ref: 'A', alt: 'T' });
  });

  it('gives ClinVar for a gene and change on GRCh37 (A3, I2)', async () => {
    const a = await annotate({ variant: 'BRAF V600E', genome_build: 'GRCh37', include: ['clinvar'] });
    expect(a.enrichments?.clinvar).toMatchObject({ status: 'found', variation_id: '13961' });
  });

  it.each(['GRCh37', 'GRCh38'] as const)('gives the protein-keyed enrichments for a gene and change on %s (A2, A4, I2)', async (build) => {
    const a = await annotate({ variant: 'TP53 R273H', genome_build: build, include: ['hotspots', 'ptms', 'mutation_assessor', 'population_frequency'] });
    expect(a.enrichments?.hotspots?.status).toBe('found');
    // dbPTM keys TP53's PTMs to ENST00000269305.8, neither build's selected version: A4's version clause.
    expect(a.enrichments?.ptms).toEqual({ status: 'unavailable' });
    expect(a.warnings.join(' ')).toContain('PTMs to ENST00000269305.8');
    expect(a.enrichments?.mutation_assessor).toMatchObject({ status: 'found', protein_change: 'p.R273H' });
    // The transcript route sends no my_variant_info block; the verified genomic call gives it (I5, decided in session).
    expect(a.enrichments?.population_frequency).toMatchObject({ status: 'found', gnomad_exome: { allele_count: 4 } });
  });

  it('gives ClinVar for a gene and change on GRCh38 from the complemented HGVS-g, which upstream gave on the transcript strand (I5, A3, F18)', async () => {
    // The transcript route answers {"clinvar":{"annotation":null}}: it looks ClinVar up by transcript-strand alleles.
    const a = await annotate({ variant: 'BRAF V600E', genome_build: 'GRCh38', include: ['clinvar'] });
    expect(a.enrichments?.clinvar).toMatchObject({ status: 'found', variation_id: '13961' });
    expect(a.provenance.data_sources.map((d) => d.source)).toContain('ClinVar');
  });

  it('verifies a gene and cDNA change on GRCh38, complementing transcript-strand alleles (I2, I5, F18)', async () => {
    const a = await annotate({ variant: 'BRAF c.1799T>A', genome_build: 'GRCh38' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_change: 'p.V600E' });
    expect(a.variant).toMatchObject({ hgvsg: '7:g.140753336A>T', chromosome: '7', start: 140753336, ref: 'A', alt: 'T' });
    expect(a.warnings).toContain(
      "Upstream gave the alleles of BRAF c.1799T>A on the transcript strand (genome-nexus/genome-nexus#898): 7:g.140753336T>A doesn't match GRCh38's reference, so both alleles were complemented, and 7:g.140753336A>T is reported.",
    );
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns REF_MISMATCH when the reference base is wrong for the transcript on %s (I2, E7)', async (build) => {
    const e = await failure(annotate({ variant: 'BRAF c.1799G>A', genome_build: build }));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.details.upstreamText).toMatch(/Reference allele extracted from .* does not match/);
  });

  it('resolves BRAF V600E on GRCh38 on the mskcc transcript, with genomic alleles, and shows the uniprot numbering (I2, I5, F18, A8)', async () => {
    const a = await annotate({ variant: 'BRAF V600E', genome_build: 'GRCh38' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_change: 'p.V600E' });
    expect(a.variant).toMatchObject({ hgvsg: '7:g.140753336A>T', chromosome: '7', start: 140753336, ref: 'A', alt: 'T' });
    expect(a.warnings.join(' ')).toContain('genome-nexus/genome-nexus#898');
    // A8's own example: upstream annotates the same ENSP input on the uniprot transcript when asked for uniprot.
    expect(a.warnings).toContain(
      'Protein numbering differs between isoforms: p.V600E on ENST00000646891 (mskcc) is p.V640E on ENST00000288602 (uniprot). Use the protein change that matches the transcript your source uses.',
    );
  });

  it('keeps the alleles and ClinVar of a plus-strand gene on GRCh38, which upstream reports on the genomic strand (I2, F18, A3)', async () => {
    const a = await annotate({ variant: 'PIK3CA H1047R', genome_build: 'GRCh38', include: ['clinvar'] });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000263967', protein_change: 'p.H1047R' });
    expect(a.variant).toMatchObject({ hgvsg: '3:g.179234297A>G', chromosome: '3', start: 179234297, ref: 'A', alt: 'G' });
    expect(a.enrichments?.clinvar).toMatchObject({ status: 'found', variation_id: '13652' });
    expect(a.warnings.join(' ')).not.toContain('genome-nexus/genome-nexus#898');
  });

  it('resolves TP53 p.R273H on GRCh38 with genomic alleles and ClinVar (I2, I5, F18, A3)', async () => {
    const a = await annotate({ variant: 'TP53 p.R273H', genome_build: 'GRCh38', include: ['clinvar'] });
    expect(a.enrichments?.clinvar?.status).toBe('found');
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000269305', protein_change: 'p.R273H' });
    expect(a.variant).toMatchObject({ hgvsg: '17:g.7673802C>T', chromosome: '17', start: 7673802, ref: 'C', alt: 'T' });
  });

  it('reports the official symbol for a synonym (F23)', async () => {
    const a = await annotate({ variant: 'p53 R273H', genome_build: 'GRCh37' });
    expect(a.gene.symbol).toBe('TP53');
    expect(a.warnings).toContain('Genome Nexus resolved the gene symbol p53 to TP53.');
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND for an unknown gene on %s (I7)', async (build) => {
    const e = await failure(annotate({ variant: 'NOTAGENE1 V600E', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Genome Nexus on ${build} has no transcript for gene symbol NOTAGENE1: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.`);
  });

  it("names both causes for a gene upstream knows but has no transcript for: LINC00473 on GRCh38 (I7, E4, #133)", async () => {
    // Recorded: GRCh38's canonical-transcript answers LINC00473 with the same 404 as an unknown symbol, though its
    // canonical-gene knows the gene; GRCh37 has its transcript.
    const e = await failure(annotate({ variant: 'LINC00473 c.1A>G', genome_build: 'GRCh38' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe('Genome Nexus on GRCh38 has no transcript for gene symbol LINC00473: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.');
  });

  it('returns REF_MISMATCH when the reference amino acid is wrong for the transcript (I2, E7)', async () => {
    const e = await failure(annotate({ variant: 'BRAF A600E', genome_build: 'GRCh37' }));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain("BRAF's mskcc transcript ENST00000288602 on GRCh37");
    expect(e.details.upstreamText).toMatch(/Sequence translated from reference .* does not match input sequence/);
  });

  it('returns REF_MISMATCH for BRAF V600E on the GRCh38 uniprot transcript, which numbers it V640 (I2, F15)', async () => {
    const e = await failure(annotate({ variant: 'BRAF V600E', genome_build: 'GRCh38', isoform_source: 'uniprot' }));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain('the other isoform_source may match');
    const a = await annotate({ variant: 'BRAF V640E', genome_build: 'GRCh38', isoform_source: 'uniprot' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000288602', protein_change: 'p.V640E' });
  });

  it('returns NOT_FOUND naming the transcript for a cDNA change upstream cannot resolve (I3)', async () => {
    const e = await failure(annotate({ variant: 'BRAF c.99999T>A', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain("could not resolve BRAF c.99999T>A on BRAF's mskcc transcript ENST00000288602 on GRCh37");
  });

  it.each([
    ['GRCh37', 7578189],
    ['GRCh38', 7674871],
  ] as const)('searches for a nonsense change too: TP53 Y220* on %s (I3, I4)', async (build, start) => {
    // The transcript route fails ("Could not uniquely determine nucleotide change"); upstream's HGVS p. is p.Tyr220Ter.
    const a = await annotate({ variant: 'TP53 Y220*', genome_build: build });
    expect(a.status).toBe('needs_disambiguation');
    expect(a.candidates?.map((c) => c.hgvsg)).toEqual([`17:g.${start}A>C`, `17:g.${start}A>T`]);
    expect(a.transcript).toMatchObject({ protein_change: 'p.Y220*', consequence: 'stop_gained', hgvsc: null });
  });

  it('returns NOT_FOUND when neither the transcript nor search resolves a protein substitution (I3)', async () => {
    const e = await failure(annotate({ variant: 'BRAF V9999E', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain(
      "could not resolve BRAF p.V9999E on BRAF's mskcc transcript ENST00000288602 on GRCh37, and its search found no genomic variant that causes p.V9999E on ENSP00000288602",
    );
  });

  it.each([
    ['GRCh37', 25380275, '.3'],
    ['GRCh38', 25227341, '.8'],
  ] as const)('returns needs_disambiguation for KRAS Q61H on %s, which two SNVs cause (I3, I4)', async (build, start, version) => {
    const a = await annotate({ variant: 'KRAS Q61H', genome_build: build, include: ['clinvar', 'hotspots'], transcripts: 'all' });
    expect(a.status).toBe('needs_disambiguation');
    expect(a.candidates).toEqual([
      { hgvsg: `12:g.${start}T>A`, input: `12:g.${start}T>A`, chromosome: '12', start, end: start, ref: 'T', alt: 'A', hgvsc: `ENST00000311936${version}:c.183A>T`, consequence: 'missense_variant', protein_change: 'p.Q61H' },
      { hgvsg: `12:g.${start}T>G`, input: `12:g.${start}T>G`, chromosome: '12', start, end: start, ref: 'T', alt: 'G', hgvsc: `ENST00000311936${version}:c.183A>C`, consequence: 'missense_variant', protein_change: 'p.Q61H' },
    ]);
    // The fields both candidates share; HGVS c. and the alternate allele differ.
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000311936', protein_change: 'p.Q61H', consequence: 'missense_variant', exon: '3/5', hgvsc: null });
    expect(a.variant).toMatchObject({ hgvsg: null, chromosome: '12', start, ref: 'T', alt: null });
    expect(a.predictions.sift.prediction).toBe('deleterious');
    // ClinVar is variant-level: left out, and not asked for. Hotspots are kept when the candidates agree.
    expect(a.enrichments?.clinvar).toBeUndefined();
    expect(a.enrichments?.hotspots?.status).not.toBe('unavailable');
    // A7: both candidates give the same transcript rows.
    expect(a.transcripts?.find((t) => t.selected)).toMatchObject({ transcript_id: 'ENST00000311936', protein_change: 'p.Q61H' });
    expect(a.warnings[0]).toContain('KRAS p.Q61H is caused by 2 genomic variants on ENST00000311936');
    expect(a.warnings[1]).toContain('found with Genome Nexus search');
  });

  it('gives no numbering warning when the two isoform sources pick different transcripts with the same change (A8)', async () => {
    const a = await annotate({ variant: 'KRAS G12D', genome_build: 'GRCh37' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000311936', protein_change: 'p.G12D' });
    // With uniprot, upstream annotates the same ENSP input on ENST00000256078, also p.G12D.
    expect(a.warnings).toEqual([]);
  });
});

describe('transcript HGVS input on recorded responses (T3.2)', () => {
  /** replayFetch, keeping the URLs it was asked for. */
  function watched() {
    const urls: string[] = [];
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) => {
      urls.push(url);
      return replay(url, init);
    };
    return { fetch, urls };
  }

  it.each([
    ['ENST00000288602:c.1799T>A', 'GRCh37', '7:g.140453136A>T'],
    ['NM_004333:c.1799T>A', 'GRCh37', '7:g.140453136A>T'],
    ['ENSP00000288602:p.Val600Glu', 'GRCh37', '7:g.140453136A>T'],
    ['NP_004324:p.Val600Glu', 'GRCh37', '7:g.140453136A>T'],
    ['ENST00000646891:c.1799T>A', 'GRCh38', '7:g.140753336A>T'],
  ] as const)('annotates %s on %s with its verified HGVS-g (I5, F16)', async (variant, build, hgvsg) => {
    const a = await annotate({ variant, genome_build: build });
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.variant).toMatchObject({ hgvsg, ref: hgvsg.slice(-3, -2), alt: hgvsg.slice(-1) });
    // F18: on GRCh38 upstream gives BRAF's alleles on the transcript strand, so the first HGVS-g is complemented.
    expect(a.warnings.some((w) => w.includes('both alleles were complemented'))).toBe(build === 'GRCh38');
  });

  it('uses the default build for transcript input (B3)', async () => {
    const a = await annotate({ variant: 'ENST00000288602:c.1799T>A' });
    expect(a.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
  });

  it.each([
    ['GRCh37', 'NM_004985.4:c.35G>A', 'version 4 of NM_004985'],
    ['GRCh38', 'NM_004333.4:c.1799T>A', 'version 4 of NM_004333'],
    ['GRCh37', 'NP_004324.1:p.Val600Glu', 'version 1 of NP_004324'],
  ] as const)('returns NOT_FOUND for a RefSeq version missing from %s (I8, F16)', async (build, variant, missing) => {
    const e = await failure(annotate({ variant, genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain(`Genome Nexus on ${build} doesn't have ${missing}`);
  });

  it('quotes upstream for an unknown RefSeq ID, which gives the same message without its version (I8, E7)', async () => {
    const e = await failure(annotate({ variant: 'NM_999999.1:c.35G>A', genome_build: 'GRCh37' }));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.upstreamText).toContain("Could not get a Transcript object for 'NM_999999.1'");
  });

  it('says a protein change on a transcript that several nucleotide changes cause needs the gene and change (I4a)', async () => {
    // q23's variant: upstream answers "Could not uniquely determine nucleotide change".
    const e = await failure(annotate({ variant: 'ENSP00000308495:p.Gln61His', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toContain('More than one nucleotide change may cause ENSP00000308495:p.Gln61His');
    expect(e.message).toContain('Give the gene symbol with the protein change, or one variant as genomic HGVS.');
    expect(e.message).not.toContain('I4a');
  });

  it('quotes upstream, not REF_MISMATCH, for a position upstream reads as "-" whatever the base (E7)', async () => {
    const e = await failure(annotate({ variant: 'ENST00000269305:c.-29+1G>A', genome_build: 'GRCh37' }));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.upstreamText).toContain('Reference allele extracted from response (-)');
  });

  it('returns REF_MISMATCH for a wrong reference base, without checking the other build (E7, B6)', async () => {
    const { fetch, urls } = watched();
    const e = await failure(annotate({ variant: 'ENST00000288602:c.1799G>A', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('REF_MISMATCH');
    expect(e.message).toContain("doesn't match the reference sequence of ENST00000288602 on GRCh37");
    expect(urls.some((u) => new URL(u).host === 'grch38.genomenexus.org')).toBe(false);
    // Upstream's message ends "Could not get a Transcript object for 'ENST00000288602'", which isn't I7's case.
    expect(urls.some((u) => new URL(u).pathname.startsWith('/ensembl/transcript'))).toBe(false);
  });

  it('warns when upstream reports the change on another transcript than the one it was given on', async () => {
    // On GRCh38, ENST00000288602 numbers BRAF V600E as V640E; upstream reports the mskcc transcript.
    const a = await annotate({ variant: 'ENST00000288602:c.1919T>A', genome_build: 'GRCh38' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_change: 'p.V600E' });
    expect(a.warnings.join(' ')).toContain('The change was given on ENST00000288602; upstream reports it on the mskcc transcript ENST00000646891');
  });

  it('warns when upstream reports a protein change given on a protein at another position', async () => {
    // GRCh38's ENSP00000288602 numbers BRAF V600E as V640E; upstream reports the mskcc transcript.
    const a = await annotate({ variant: 'ENSP00000288602:p.Val640Glu', genome_build: 'GRCh38' });
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_change: 'p.V600E' });
    expect(a.warnings.join(' ')).toContain(
      'The change was given on ENSP00000288602 as p.Val640Glu; upstream reports it on the mskcc transcript ENST00000646891 as p.Val600Glu',
    );
  });

  it('annotates a change other than an SNV as given, without HGVS-g or, on GRCh38, alleles (I5a, F18)', async () => {
    const a = await annotate({ variant: 'ENST00000646891:c.1799_1800delinsAA', genome_build: 'GRCh38', include: ['clinvar'] });
    expect(a.variant).toMatchObject({ hgvsg: null, chromosome: '7', start: 140753335, end: 140753336, ref: null, alt: null });
    expect(a.enrichments?.clinvar).toEqual({ status: 'unavailable' });
    expect(a.warnings.join(' ')).toContain("isn't a single-nucleotide change, so it is annotated as given and no genomic HGVS is built for it");
    expect(a.warnings.join(' ')).toContain('genome-nexus/genome-nexus#898');
  });

  it('keeps the alleles of a change other than an SNV on GRCh37 (I5a)', async () => {
    const a = await annotate({ variant: 'ENST00000275493:c.2235_2249del', genome_build: 'GRCh37' });
    expect(a.variant).toMatchObject({ hgvsg: null, ref: 'GGAATTAAGAGAAGC', alt: '-' });
    expect(a.warnings.join(' ')).toContain("isn't a single-nucleotide change");
    expect(a.warnings.join(' ')).not.toContain('genome-nexus/genome-nexus#898');
  });

  /** A fake upstream for a transcript HGVS at 1:100 C>A, with per-HGVS-g answers for the verification. */
  function verifyFake(genomic: Record<string, unknown>, location: unknown = { chromosome: '1', start: 100, end: 100, referenceAllele: 'C', variantAllele: 'A' }) {
    return fake((url) => {
      const id = decodeURIComponent(new URL(url).pathname.slice('/annotation/'.length));
      if (id.includes(':g.')) return genomic[id] ?? { successfully_annotated: false, errorMessage: 'unexpected' };
      const summary = { genomicLocation: location, transcriptConsequenceSummary: { transcriptId: 'ENST00000000001', hugoGeneSymbol: 'G', hgvspShort: 'p.Q61H' } };
      return { successfully_annotated: true, annotation_summary: summary };
    });
  }
  const mismatch = (at: string) => ({ successfully_annotated: false, errorMessage: `Reference allele extracted from ${at} (G) does not match given reference allele` });

  it('returns UPSTREAM_ERROR naming the location when neither the HGVS-g nor its complement matches (I5)', async () => {
    const { fetch } = verifyFake({ '1:g.100C>A': mismatch('1:100-100'), '1:g.100G>T': mismatch('1:100-100') });
    const e = await failure(annotate({ variant: 'ENST00000000001:c.183A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('placed ENST00000000001:c.183A>T at 1:100 C>A, but neither 1:g.100C>A nor 1:g.100G>T');
  });

  it('returns UPSTREAM_ERROR when the verification fails otherwise, without a complement (I5)', async () => {
    const { fetch, urls } = verifyFake({ '1:g.100C>A': { successfully_annotated: false, errorMessage: 'Error from VEP' } });
    const e = await failure(annotate({ variant: 'ENST00000000001:c.183A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('annotating 1:g.100C>A to verify it failed');
    expect(e.details.upstreamText).toBe('Error from VEP');
    expect(urls.some((u) => u.includes('1%3Ag.100G%3ET'))).toBe(false);
  });

  it('returns UPSTREAM_ERROR when the verified HGVS-g gives another protein change (I5)', async () => {
    const other = { successfully_annotated: true, annotation_summary: { transcriptConsequenceSummary: { transcriptId: 'ENST00000000001', hgvspShort: 'p.Q61K' } } };
    const { fetch } = verifyFake({ '1:g.100C>A': other });
    const e = await failure(annotate({ variant: 'ENST00000000001:c.183A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('but 1:g.100C>A annotates as p.Q61K, so the genomic variant is unknown');
  });

  it.each([{}, { chromosome: 'chrUn_1', start: 100, end: 100, referenceAllele: 'C', variantAllele: 'A' }])(
    'builds no HGVS-g when upstream gives no usable location (%o)',
    async (location) => {
      const { fetch } = verifyFake({}, location);
      const a = await annotate({ variant: 'ENST00000000001:c.183A>T', genome_build: 'GRCh37' }, {}, fetch);
      expect(a.variant.hgvsg).toBeNull();
      expect(a.warnings[0]).toBe(
        'Upstream gave no location in the chromosome and position format for ENST00000000001:c.183A>T, so no genomic HGVS is built for it.',
      );
    },
  );

  it('leaves out the alleles of an unusable location on GRCh38, as for a change other than an SNV (I5a)', async () => {
    const { fetch } = verifyFake({}, { chromosome: 'chrUn_1', start: 100, end: 100, referenceAllele: 'C', variantAllele: 'A' });
    const a = await annotate({ variant: 'ENST00000000001:c.183A>T', genome_build: 'GRCh38' }, {}, fetch);
    expect(a.variant).toMatchObject({ hgvsg: null, ref: null, alt: null });
    expect(a.warnings[0]).toContain('genome-nexus/genome-nexus#898');
  });

  it("doesn't pass on upstream's HGVS-g for a change the server builds none for (I5a)", async () => {
    const location = { chromosome: '1', start: 100, end: 101, referenceAllele: 'CG', variantAllele: 'TT' };
    const inner = verifyFake({}, location);
    const fetch: FetchLike = async (url, init) => {
      const res = await inner.fetch(url, init);
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify(new URL(url).pathname === '/version' ? body : { ...body, hgvsg: '1:g.100_101delinsTT' }), { status: 200 });
    };
    const a = await annotate({ variant: 'ENST00000000001:c.183_184delinsAA', genome_build: 'GRCh37' }, {}, fetch);
    expect(a.variant).toMatchObject({ hgvsg: null, ref: 'CG', alt: 'TT' });
  });

  it("quotes upstream's first message when I8's retry without the version fails (I8, E7)", async () => {
    const fetch: FetchLike = (url) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (path === '/version') return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      if (path.includes('NM_000001.1')) {
        const body = { successfully_annotated: false, errorMessage: "Could not get a Transcript object for 'NM_000001.1'" };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      }
      return Promise.resolve(new Response('', { status: 500 }));
    };
    const e = await failure(annotate({ variant: 'NM_000001.1:c.35G>A', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.upstreamText).toBe("Could not get a Transcript object for 'NM_000001.1'");
  });

  // I7: only /ensembl/transcript/{id}'s empty 200 body says an Ensembl transcript is unknown (F23, F24).
  it.each([
    ['GRCh37', 'ENST00000646891:c.1799T>A', 'ENST00000646891'],
    ['GRCh37', 'ENST99999999999:c.1799T>A', 'ENST99999999999'],
    ['GRCh38', 'ENST99999999999:c.1799T>A', 'ENST99999999999'],
    ['GRCh38', 'ENST99999999999.3:c.1799T>A', 'ENST99999999999.3'],
  ] as const)('returns NOT_FOUND for a transcript unknown on %s: %s (I7)', async (build, variant, id) => {
    const { fetch, urls } = watched();
    const e = await failure(annotate({ variant, genome_build: build }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    const bare = id.replace(/\.\d+$/, '');
    const lookedUp = id === bare ? '' : ` It was looked up as ${bare}, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown.`;
    expect(e.message).toBe(`Transcript ${id} is not known to Genome Nexus on ${build}.${lookedUp} Check the transcript ID and the build.`);
    expect(urls.map((u) => new URL(u).pathname)).toContain(`/ensembl/transcript/${bare}`);
  });

  it('looks a versioned transcript ID up without its version, and says so (q25: I7)', async () => {
    // GRCh38 has ENST00000646891 (BRAF's mskcc transcript); GRCh37 doesn't.
    const { fetch, urls } = watched();
    const e = await failure(annotate({ variant: 'ENST00000646891.2:c.1799T>A', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(
      'Transcript ENST00000646891.2 is not known to Genome Nexus on GRCh37. It was looked up as ENST00000646891, without its version, ' +
        "because Genome Nexus's transcript lookup answers every versioned ID as unknown. Check the transcript ID and the build.",
    );
    expect(urls.map((u) => new URL(u).pathname)).toContain('/ensembl/transcript/ENST00000646891');
    expect(urls.some((u) => new URL(u).pathname === '/ensembl/transcript/ENST00000646891.2')).toBe(false);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('quotes upstream on %s, saying it has the transcript, for a position it cannot map on a known transcript (I7, E7)', async (build) => {
    // Upstream's message ends "Could not get a Transcript object for 'ENST00000288602'" here too.
    const e = await failure(annotate({ variant: 'ENST00000288602:c.99999T>A', genome_build: build }));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain(`Genome Nexus on ${build} has ENST00000288602, though upstream's annotation couldn't use it.`);
    expect(e.details.upstreamText).toContain('Unable to map the cDNA coordinates 99999-99999');
  });

  /** Upstream's "no Transcript object" answer for `id`, and `lookup` for /ensembl/transcript/{bare ID}. */
  function noTranscript(id: string, lookup: () => Response) {
    const bare = id.replace(/\.\d+$/, '');
    const paths: string[] = [];
    const fetch: FetchLike = (url) => {
      const path = decodeURIComponent(new URL(url).pathname);
      paths.push(path);
      if (path === '/version') return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      if (path === `/ensembl/transcript/${bare}`) return Promise.resolve(lookup());
      const body = { successfully_annotated: false, errorMessage: `Unable to parse HGVS notation '${id}:c.1799T>A': Could not get a Transcript object for '${bare}'` };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    return { fetch, paths };
  }

  it("quotes upstream when the transcript lookup finds the transcript, naming the version it dropped (I7, E7)", async () => {
    const { fetch } = noTranscript('ENST00000000001.5', () => new Response(JSON.stringify({ transcriptId: 'ENST00000000001' }), { status: 200 }));
    const e = await failure(annotate({ variant: 'ENST00000000001.5:c.1799T>A', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toContain('Genome Nexus on GRCh37 has ENST00000000001 (looked up without its version)');
    expect(e.details.upstreamText).toContain("Could not get a Transcript object for 'ENST00000000001'");
  });

  it.each([
    ['a 404, which an unknown route also gets', () => new Response('', { status: 404 }), 'UPSTREAM_ERROR', 404],
    ['a 503 twice', () => new Response('', { status: 503 }), 'UPSTREAM_ERROR', 503],
    ['a 200 with HTML', () => new Response('<html></html>', { status: 200 }), 'UPSTREAM_NON_JSON', undefined],
  ] as const)('fails as E5–E6 say, not NOT_FOUND, when the transcript lookup gets %s (I7, E5a)', async (_what, lookup, code, status) => {
    const { fetch, paths } = noTranscript('ENST00000000001', lookup);
    const e = await failure(annotate({ variant: 'ENST00000000001:c.1799T>A', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe(code);
    expect(e.details.status).toBe(status);
    // The annotation's message is still quoted (X4).
    expect(e.details.upstreamText).toContain("Could not get a Transcript object for 'ENST00000000001'");
    expect(paths.filter((p) => p === '/ensembl/transcript/ENST00000000001').length).toBe(status === 503 ? 2 : 1);
  });

  it('times out the call when the deadline passes during the transcript lookup (I7, E5b)', async () => {
    const fetch: FetchLike = (url, init) => {
      const path = decodeURIComponent(new URL(url).pathname);
      if (path === '/version') return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      if (path.startsWith('/ensembl/transcript/')) {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      }
      const body = { successfully_annotated: false, errorMessage: "Could not get a Transcript object for 'ENST00000000001'" };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    const { client, config } = setup({}, fetch);
    const e = await failure(annotateVariant(client, config, { variant: 'ENST00000000001:c.1799T>A', genome_build: 'GRCh37' }, callDeadline(100)));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('makes no transcript lookup for a protein ID, which the lookup endpoint does not read (I7, E7)', async () => {
    const { fetch, urls } = watched();
    const e = await failure(annotate({ variant: 'ENSP99999999999:p.Val600Glu', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.upstreamText).toContain("Could not get a Transcript object for 'ENSP99999999999'");
    expect(urls.some((u) => new URL(u).pathname.startsWith('/ensembl/'))).toBe(false);
  });
});

describe('rsID input on recorded responses (T3.3)', () => {
  it.each([
    ['GRCh37', 140453136, 'ENST00000288602'],
    ['GRCh38', 140753336, 'ENST00000646891'],
  ] as const)('returns needs_disambiguation for rs113488022 on %s, one candidate per alternate allele, none annotated (q11: I6)', async (build, start, transcript) => {
    const a = await annotate({ variant: 'rs113488022', genome_build: build });
    expect(a.status).toBe('needs_disambiguation');
    expect(a.candidates?.map((c) => [c.input, c.alt, c.protein_change, c.hgvsg])).toEqual([
      [`7,${start},${start},A,C`, 'C', 'p.V600G', null],
      [`7,${start},${start},A,G`, 'G', 'p.V600A', null],
      [`7,${start},${start},A,T`, 'T', 'p.V600E', null],
    ]);
    expect(a.variant).toEqual({ hgvsg: null, chromosome: '7', start, end: start, ref: 'A', alt: null, type: null });
    expect(a.gene).toEqual({ symbol: 'BRAF', entrez_id: '673' });
    expect(a.transcript).toMatchObject({ transcript_id: transcript, protein_change: null, hgvsc: null });
    expect(a.provenance).toMatchObject({ build, transcript_id: transcript, isoform_source: 'mskcc' });
    expect(a.provenance.data_notes).toHaveLength(build === 'GRCh38' ? 2 : 0);
    expect(a.warnings[0]).toContain(`rs113488022 has 3 alternate alleles on ${build} in BRAF: 7,${start},${start},A,C (p.V600G)`);
  });

  it("reports no Entrez gene ID when the dbSNP summary's entrezGeneId isn't one (I6, #136)", async () => {
    // Faked: a search of every recorded fixture found no entrezGeneId that isn't digits, so rs113488022's recording is given "NaN".
    const a = await annotate({ variant: 'rs113488022', genome_build: 'GRCh37' }, {}, entrezAs('NaN'));
    expect(a.status).toBe('needs_disambiguation');
    expect(a.gene).toEqual({ symbol: 'BRAF', entrez_id: null });
  });

  it('leaves enrichments and transcript rows out of an rsID with several alleles, saying why (I6)', async () => {
    const a = await annotate({ variant: 'rs113488022', genome_build: 'GRCh37', include: ['clinvar', 'hotspots'], transcripts: 'all' });
    expect(a.enrichments).toEqual({ clinvar: { status: 'unavailable' }, hotspots: { status: 'unavailable' } });
    expect(a.transcripts).toBeUndefined();
    expect(a.warnings.join(' ')).toContain('clinvar, hotspots are unavailable here');
    expect(a.warnings.join(' ')).toContain('transcripts "all" is not given');
  });

  it('annotates an rsID with one alternate allele as coordinates, saying so (I6)', async () => {
    const a = await annotate({ variant: 'rs397507444', genome_build: 'GRCh37' });
    expect(a.status).toBe('annotated');
    expect(a.variant).toMatchObject({ hgvsg: '1:g.11854464T>G', chromosome: '1', start: 11854464, ref: 'T', alt: 'G' });
    expect(a.gene.symbol).toBe('MTHFR');
    expect(a.transcript.protein_change).toBe('p.E433A');
    expect(a.warnings[0]).toBe('rs397507444 has one alternate allele on GRCh37, so it is annotated as 1,11854464,11854464,T,G.');
  });

  it("converts an rsID insertion's positions from VEP's convention to the flanking positions (I6, #60)", async () => {
    const a = await annotate({ variant: 'rs80357906', genome_build: 'GRCh37' });
    expect(a.variant).toMatchObject({ hgvsg: '17:g.41209082_41209083insG', start: 41209082, end: 41209083, ref: '-', alt: 'G' });
    expect(a.transcript.protein_change).toBe('p.Q1756Pfs*74');
    expect(a.warnings[0]).toContain('annotated as 17,41209082,41209083,-,G');
  });

  it('annotates an rsID deletion with its positions as given (I6)', async () => {
    const a = await annotate({ variant: 'rs80359550', genome_build: 'GRCh37' });
    expect(a.variant).toMatchObject({ hgvsg: '13:g.32914438del', start: 32914438, end: 32914438, ref: 'T', alt: '-' });
    expect(a.warnings[0]).toContain('annotated as 13,32914438,32914438,T,-');
  });

  it('lists a multi-allelic indel site as upstream gives it, each candidate in the coordinate format (I6)', async () => {
    const a = await annotate({ variant: 'rs113993960', genome_build: 'GRCh37' });
    // CFTR F508del and F508dup: upstream's alleles aren't trimmed to the changed bases, and need not be.
    expect(a.candidates?.map((c) => [c.input, c.protein_change])).toEqual([
      ['7,117199645,117199648,TCTT,T', 'p.F508del'],
      ['7,117199645,117199648,TCTT,TCTTCTT', 'p.F508dup'],
    ]);
  });

  it('returns NOT_FOUND for an rsID upstream does not know (I6)', async () => {
    const e = await failure(annotate({ variant: 'rs999999999999', genome_build: 'GRCh37' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe('Genome Nexus on GRCh37 has no variant rs999999999999. Check the rsID and the build.');
    expect(e.details.upstreamText).toContain("No variant found with ID 'rs999999999999'");
  });
});

describe('the hotspot cross-check (A5, T3.4)', () => {
  /** replayFetch, keeping the URLs it was asked for. */
  function watched() {
    const urls: string[] = [];
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) => {
      urls.push(url);
      return replay(url, init);
    };
    return { fetch, urls };
  }
  const crossChecked = (urls: readonly string[]) => urls.some((u) => new URL(u).pathname === '/cancer_hotspots/transcript');

  it('reports BRAF V600E on GRCh38 as a possible hotspot, found by the cross-check on another transcript (A5, F13, F17)', async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_change: 'p.V600E' });
    // Upstream's own GRCh38 annotation misses it (genome-nexus/genome-nexus#898); if that is fixed, upstream finds it.
    if (crossChecked(urls)) {
      expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check' });
      if (a.enrichments?.hotspots?.status === 'possible') {
        expect(a.enrichments.hotspots.hits).toContainEqual(expect.objectContaining({ transcript_id: 'ENST00000288602', residue: 'V600', type: 'single residue' }));
      }
      expect(a.warnings.join(' ')).toMatch(/Possible hotspot: .*cross-check across BRAF's transcripts matched p\.V600E on ENST00000646891 \(selected\).*keyed to ENST00000288602/);
      expect(a.warnings.join(' ')).not.toContain('known to miss hotspots');
    } else {
      expect(a.enrichments?.hotspots?.status).toBe('found');
    }
  });

  it("compares in mskcc's numbering too when uniprot is selected: BRAF p.V640E on GRCh38 (A5, A8)", async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: '7:g.140753336A>T', genome_build: 'GRCh38', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST00000288602', protein_change: 'p.V640E' });
    // Recorded: upstream's own annotation found none on ENST00000288602 in V640 numbering.
    expect(crossChecked(urls)).toBe(true);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check' });
    expect(a.warnings.join(' ')).toContain('matched p.V600E on ENST00000646891 (mskcc)');
  });

  it('cross-checks each candidate of a needs_disambiguation row on its selected transcript: BRAF p.K601N on GRCh38 (A5, I4)', async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: 'BRAF p.K601N', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.status).toBe('needs_disambiguation');
    expect(crossChecked(urls)).toBe(true);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check' });
    expect(a.warnings.join(' ')).toMatch(/Possible hotspot: .*matched p\.K601N on ENST00000646891 \(selected\)/);
  });

  it("compares each candidate in mskcc's numbering too when uniprot is selected: BRAF p.K641N on GRCh38 (A5, I4)", async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: 'BRAF p.K641N', genome_build: 'GRCh38', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.status).toBe('needs_disambiguation');
    expect(crossChecked(urls)).toBe(true);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check' });
    expect(a.warnings.join(' ')).toMatch(/Possible hotspot: .*matched p\.K601N on ENST00000646891 \(mskcc\)/);
    // A8 doesn't apply to a needs_disambiguation row.
    expect(a.warnings.join(' ')).not.toMatch(/numbering differs|Protein change differs|wasn't checked/);
  });

  it('makes no cross-check for a synonymous change at a hotspot residue: BRAF p.V600= stays none found (A5, #67)', async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: '7:g.140453135C>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.transcript.protein_change).toBe('p.V600=');
    expect(a.enrichments?.hotspots).toEqual({ status: 'none_found' });
    expect(crossChecked(urls)).toBe(false);
  });

  it('cross-checks a missense change with no hotspot and still finds none: TP53 p.P72R on GRCh37 (A5)', async () => {
    const { fetch, urls } = watched();
    const a = await annotate({ variant: '17:g.7579472G>C', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.transcript.protein_change).toBe('p.P72R');
    expect(a.enrichments?.hotspots).toEqual({ status: 'none_found' });
    expect(crossChecked(urls)).toBe(true);
    expect(a.warnings).toEqual([]);
  });

  const V600E = {
    transcriptId: 'ENST1',
    hugoGeneSymbol: 'BRAF',
    hgvsp: 'p.Val600Glu',
    hgvspShort: 'p.V600E',
    proteinPosition: { start: 600, end: 600 },
    aminoAcidRef: 'V',
    aminoAcidAlt: 'E',
    consequenceTerms: 'missense_variant',
    variantClassification: 'Missense_Mutation',
  };
  interface Fake {
    /** The gene's transcripts, from /ensembl/transcript. */
    readonly transcripts?: unknown;
    /** The selected transcript's summary, by isoform source (default V600E on ENST1 for every source). */
    readonly summaries?: Readonly<Record<string, Record<string, unknown>>>;
    /** Requests that never answer, until the call's deadline aborts them. */
    readonly hang?: (path: string, isoform: string | null) => boolean;
    /** Requests answered with this HTTP status and an empty body. */
    readonly status?: (path: string, isoform: string | null) => number | null;
  }
  /** Upstream finds no hotspot for the variant; the gene's transcripts and hotspots are given. */
  function upstream(hotspots: unknown, fake: Fake = {}) {
    const calls: string[] = [];
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      const p = u.pathname;
      const isoform = u.searchParams.get('isoformOverrideSource');
      calls.push(`${init.method ?? 'GET'} ${p}${isoform === null ? '' : ` ${isoform}`}`);
      if (fake.hang?.(p, isoform) === true) {
        return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      }
      const status = fake.status?.(p, isoform) ?? null;
      if (status !== null) return Promise.resolve(new Response('', { status, headers: { 'Retry-After': '7' } }));
      const json =
        p === '/version'
          ? { genomeNexus: { server: { version: '9.9' } } }
          : p === '/ensembl/transcript'
            ? (fake.transcripts ?? [{ transcriptId: 'ENST1' }, { transcriptId: 'ENST2' }])
            : p === '/cancer_hotspots/transcript'
              ? hotspots
              : {
                  successfully_annotated: true,
                  annotation_summary: {
                    variantType: 'SNP',
                    genomicLocation: { chromosome: '7', start: 1, end: 1, referenceAllele: 'A', variantAllele: 'T' },
                    transcriptConsequenceSummary: fake.summaries?.[isoform ?? ''] ?? V600E,
                  },
                  hotspots: { annotation: [[]] },
                };
      if (json instanceof Error) return Promise.resolve(new Response('', { status: 500 }));
      return Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
    };
    return { fetch, calls };
  }
  /** annotateVariant with a short call deadline. */
  const annotateBy = (ms: number, args: AnnotateArgs, fetch: FetchLike) => {
    const { client, config } = setup({}, fetch);
    return annotateVariant(client, config, args, callDeadline(ms));
  };
  const v600 = (transcriptId: string) => ({ transcriptId, residue: 'V600', type: 'single residue', tumorCount: 897, version: 'v2' });

  it("adds the selected transcript to the gene's transcripts it asks hotspots for, as get_cancer_hotspots does (A5)", async () => {
    // Faked: in the recordings the selected transcript is always among the gene's; this checks the request A5 sends when it isn't.
    const id = 'ENST00000288602';
    const { fetch: answer } = upstream([{ transcriptId: id, hotspots: [v600(id)] }], { transcripts: [{ transcriptId: 'ENST2' }], summaries: { mskcc: { ...V600E, transcriptId: id } } });
    const sent: unknown[] = [];
    const fetch: FetchLike = (url, init) => {
      if (new URL(url).pathname === '/cancer_hotspots/transcript') sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    };
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(sent).toEqual([['ENST2', id]]);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'found', found_by: 'cross_check' });
  });

  it("doesn't add a selected transcript ID that isn't an Ensembl one to the hotspot request (A5, X1)", async () => {
    // Faked: recorded transcript IDs are all ENST followed by 11 digits.
    const { fetch: answer } = upstream([], { transcripts: [{ transcriptId: 'ENST2' }], summaries: { mskcc: { ...V600E, transcriptId: 'ENST1&x=1' } } });
    const sent: unknown[] = [];
    const fetch: FetchLike = (url, init) => {
      if (new URL(url).pathname === '/cancer_hotspots/transcript') sent.push(JSON.parse(String(init.body)));
      return answer(url, init);
    };
    await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(sent).toEqual([['ENST2']]);
  });

  it("runs the cross-check for a clone-based gene name as upstream records them, such as AC000111.3 (A5, X1)", async () => {
    const { fetch, calls } = upstream([], { summaries: { mskcc: { ...V600E, hugoGeneSymbol: 'AC000111.3' } } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({ status: 'none_found' });
    expect(calls).toContain('GET /ensembl/transcript');
    expect(calls).toContain('POST /cancer_hotspots/transcript');
  });

  it("makes hotspots unavailable, sending nothing for the gene, when upstream's gene symbol isn't one (A5, X1)", async () => {
    // Faked: recorded symbols hold letters, digits, '.' and '-' (AC000111.3); one with '&' or a space can't be made to come back on demand.
    const { fetch, calls } = upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }], { summaries: { mskcc: { ...V600E, hugoGeneSymbol: 'BRAF&x=1' } } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({ status: 'unavailable' });
    expect(a.warnings).toEqual([
      "Upstream's hotspot annotation found none, and the cross-check across the gene's transcripts couldn't run, because upstream's gene symbol isn't a valid one, so hotspots are unavailable for this call.",
    ]);
    expect(calls.some((c) => c.startsWith('GET /ensembl/transcript') || c.startsWith('POST /cancer_hotspots'))).toBe(false);
  });

  it("confirms a match on GRCh37 keyed to the annotated transcript, in its own numbering, and says the cross-check found it (A5)", async () => {
    const { fetch, calls } = upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }, { transcriptId: 'ENST2', hotspots: [] }]);
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({
      status: 'found',
      found_by: 'cross_check',
      hits: [{ transcript_id: 'ENST1', residue: 'V600', type: 'single residue', tumor_count: 897, version: 'v2' }],
    });
    expect(a.warnings).toEqual([
      "Upstream's hotspot annotation found none; the cross-check across BRAF's transcripts found V600 (single residue) on ENST1, the transcript this variant was annotated on, in its own numbering.",
    ]);
    expect(calls).toContain('GET /ensembl/transcript');
    expect(calls).toContain('POST /cancer_hotspots/transcript');
    expect(a.provenance.data_sources.find((d) => d.source === 'Cancer Hotspots')?.version).toBe('v2');
  });

  it('names every version the matched hits carry in E2, and none from a hit without one (A5, E2)', async () => {
    for (const [versions, expected] of [
      [['v2', 'v3'], 'v2, v3'],
      [['v2', null], 'v2'],
    ] as const) {
      const hits = versions.map((version, i) => ({ ...v600('ENST1'), tumorCount: 897 + i, version }));
      const { fetch } = upstream([{ transcriptId: 'ENST1', hotspots: hits }]);
      const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
      expect([versions, a.provenance.data_sources.find((d) => d.source === 'Cancer Hotspots')?.version]).toEqual([versions, expected]);
    }
  });

  it('reports a match keyed to another transcript only as possible, naming it (A5, F13)', async () => {
    const { fetch } = upstream([{ transcriptId: 'ENST2', hotspots: [v600('ENST2')] }]);
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check', hits: [expect.objectContaining({ transcript_id: 'ENST2' })] });
    expect(a.warnings.join(' ')).toMatch(/^Possible hotspot: .*keyed to ENST2\. That transcript's numbering may differ from this variant's, so this is not confirmed\.$/);
  });

  it('reports a match on the annotated transcript only as possible on GRCh38 (A5, F17)', async () => {
    const { fetch } = upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }]);
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots?.status).toBe('possible');
    expect(a.warnings.join(' ')).toContain('on GRCh38 the hotspot data may use another version of it');
    expect(a.warnings.join(' ')).not.toContain('known to miss hotspots');
  });

  it("makes hotspots unavailable, listing no hotspot source, when a cross-check request fails; the call doesn't fail (A5, E2)", async () => {
    const args: AnnotateArgs = { variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] };
    for (const status of [429, 503, 500]) {
      for (const failing of ['/ensembl/transcript', '/cancer_hotspots/transcript']) {
        const { fetch } = upstream([], { status: (p) => (p === failing ? status : null) });
        const a = await annotate(args, {}, fetch);
        expect([failing, status, a.enrichments?.hotspots]).toEqual([failing, status, { status: 'unavailable' }]);
        expect(a.warnings).toEqual(["Upstream's hotspot annotation found none, and the cross-check across BRAF's transcripts failed, so hotspots are unavailable for this call."]);
        expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('Cancer Hotspots');
        expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('3D Hotspots');
      }
    }
  });

  it('makes hotspots unavailable, not none found, when a cross-check answer has no hotspot list (A5)', async () => {
    const args: AnnotateArgs = { variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] };
    for (const [hotspots, transcripts] of [[{}, undefined], [[{ transcriptId: 'ENST1' }], undefined], [[], {}]] as const) {
      const { fetch } = upstream(hotspots, transcripts === undefined ? {} : { transcripts });
      const a = await annotate(args, {}, fetch);
      expect(a.enrichments?.hotspots).toEqual({ status: 'unavailable' });
      expect(a.warnings).toEqual(["Upstream's hotspot annotation found none, and the cross-check across BRAF's transcripts failed, so hotspots are unavailable for this call."]);
    }
  });

  it("drops A3's GRCh38 warning when a failed cross-check makes hotspots unavailable (A5, A3)", async () => {
    const { fetch } = upstream([], { status: (p) => (p === '/cancer_hotspots/transcript' ? 500 : null) });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({ status: 'unavailable' });
    expect(a.warnings.join(' ')).not.toContain('known to miss hotspots');
  });

  it("says the mskcc transcript wasn't compared when A8's reference request fails (A5)", async () => {
    const { fetch } = upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }], { status: (p, source) => (p.startsWith('/annotation/') && source === 'mskcc' ? 500 : null) });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'found', found_by: 'cross_check' });
    expect(a.warnings).toContain("The hotspot cross-check compared this variant on ENST1 only, not on the mskcc transcript: its annotation request failed or didn't finish in time.");
  });

  it('makes hotspots unavailable, listing no hotspot source, when only the failed mskcc comparison was possible (A5, A4, E2)', async () => {
    const intronic = { transcriptId: 'ENST2', hugoGeneSymbol: 'BRAF', consequenceTerms: 'intron_variant', variantClassification: 'Intron' };
    const { fetch } = upstream([], { summaries: { uniprot: intronic }, status: (p, source) => (p.startsWith('/annotation/') && source === 'mskcc' ? 500 : null) });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({ status: 'unavailable' });
    // No A8 note: the selected transcript has no protein change, so the request was A5's alone.
    expect(a.warnings).toEqual([
      "Upstream's hotspot annotation found none, and the cross-check could compare this variant only on the mskcc transcript, which wasn't available (its annotation request failed or didn't finish in time), so hotspots are unavailable for this call.",
    ]);
    expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('Cancer Hotspots');
    expect(a.provenance.data_sources.map((d) => d.source)).not.toContain('3D Hotspots');
  });

  it('asks for no mskcc reference for A5 when upstream already found a hotspot (A5, A8)', async () => {
    const intronic = { transcriptId: 'ENST2', hugoGeneSymbol: 'BRAF', consequenceTerms: 'intron_variant', variantClassification: 'Intron' };
    const { fetch: base } = upstream([], { summaries: { uniprot: intronic } });
    const calls: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      calls.push(`${u.pathname} ${u.searchParams.get('isoformOverrideSource') ?? ''}`);
      const r = await base(url, init);
      if (!u.pathname.startsWith('/annotation/')) return r;
      const body = (await r.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, hotspots: { annotation: [[{ transcriptId: 'ENST2', residue: 'V600', type: 'single residue', tumorCount: 1 }]] } }), { status: 200 });
    };
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots?.status).toBe('found');
    expect(calls.filter((c) => c.endsWith(' mskcc'))).toEqual([]);
  });

  it("asks for the selected transcript's hotspots when upstream lists no transcript for the gene, and finds none (A5)", async () => {
    const id = 'ENST00000288602';
    const { fetch, calls } = upstream([{ transcriptId: id, hotspots: [] }], { transcripts: [], summaries: { mskcc: { ...V600E, transcriptId: id } } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, fetch);
    expect(a.enrichments?.hotspots).toEqual({ status: 'none_found' });
    expect(calls).toContain('GET /ensembl/transcript');
    expect(calls).toContain('POST /cancer_hotspots/transcript');
    expect(a.warnings).toEqual([]);
  });

  it('returns the annotation with hotspots unavailable when the deadline passes during the cross-check (A5, E5b)', async () => {
    const { fetch } = upstream([], { hang: (p) => p === '/cancer_hotspots/transcript' });
    const a = await annotateBy(100, { variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, fetch);
    expect(a.transcript.protein_change).toBe('p.V600E');
    expect(a.enrichments?.hotspots).toEqual({ status: 'unavailable' });
    expect(a.warnings).toEqual(["Upstream's hotspot annotation found none, and the cross-check across BRAF's transcripts didn't finish in time, so hotspots are unavailable for this call."]);
  });

  it("leaves out the candidates' cross-check warnings when their hotspots differ (A5, I4, E3)", async () => {
    const found = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }]).fetch);
    const none = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', include: ['hotspots'] }, {}, upstream([]).fetch);
    expect(found.warnings).toHaveLength(1);
    const row = disambiguation([found, none], ['7:g.1A>T', '7:g.1A>C'], ['hotspots'], []);
    expect(row.enrichments?.hotspots).toEqual({ status: 'unavailable' });
    expect(row.warnings).toEqual(["The candidates' hotspots results differ, so they are unavailable here; annotate one candidate for them."]);
    // When they agree, the shared warning stays.
    expect(disambiguation([found, found], ['a', 'b'], ['hotspots'], []).warnings).toEqual(found.warnings);
    // On GRCh38, A3's "may be wrong" warning from a candidate left none found goes too.
    const possible = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }]).fetch);
    const none38 = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh38', include: ['hotspots'] }, {}, upstream([]).fetch);
    expect(none38.warnings.join(' ')).toContain('known to miss hotspots');
    expect(disambiguation([possible, none38], ['a', 'b'], ['hotspots'], []).warnings).toEqual(["The candidates' hotspots results differ, so they are unavailable here; annotate one candidate for them."]);
  });

  it("doesn't wait for A8's reference request: a late one leaves the cross-check to finish and the call to succeed (A5, A8, E5b)", async () => {
    const hotspots = [{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }];
    for (const isoform of ['mskcc', 'uniprot'] as const) {
      const reference = isoform === 'mskcc' ? 'uniprot' : 'mskcc';
      const { fetch, calls } = upstream(hotspots, { hang: (p, source) => p.startsWith('/annotation/') && source === reference });
      const a = await annotateBy(300, { variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: isoform, include: ['hotspots'] }, fetch);
      expect(calls).toContain('POST /cancer_hotspots/transcript');
      expect(a.enrichments?.hotspots).toMatchObject({ status: 'found', found_by: 'cross_check' });
      expect(a.warnings.join(' ')).toContain("Protein numbering wasn't checked against");
    }
  });

  it("compares the mskcc transcript when uniprot's has no protein change, with no A8 warning (A5, A8)", async () => {
    const intronic = { transcriptId: 'ENST2', hugoGeneSymbol: 'BRAF', consequenceTerms: 'intron_variant', variantClassification: 'Intron' };
    const { fetch, calls } = upstream([{ transcriptId: 'ENST1', hotspots: [v600('ENST1')] }], { summaries: { uniprot: intronic } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot', include: ['hotspots'] }, {}, fetch);
    expect(a.transcript).toMatchObject({ transcript_id: 'ENST2', protein_change: null });
    expect(calls.filter((c) => c.endsWith(' mskcc'))).toHaveLength(1);
    // Keyed to the mskcc transcript, not the one the variant was annotated on, so only possible.
    expect(a.enrichments?.hotspots).toMatchObject({ status: 'possible', found_by: 'cross_check' });
    expect(a.warnings).toEqual([expect.stringMatching(/^Possible hotspot: .*matched p\.V600E on ENST1 \(mskcc\) with V600 \(single residue\), keyed to ENST1\./)]);
  });

  it("asks for no reference when uniprot's transcript has no protein change and hotspots aren't included (A8)", async () => {
    const intronic = { transcriptId: 'ENST2', hugoGeneSymbol: 'BRAF', consequenceTerms: 'intron_variant', variantClassification: 'Intron' };
    const { fetch, calls } = upstream([], { summaries: { uniprot: intronic } });
    const a = await annotate({ variant: '7:g.1A>T', genome_build: 'GRCh37', isoform_source: 'uniprot' }, {}, fetch);
    expect(a.warnings).toEqual([]);
    expect(calls.filter((c) => c.endsWith(' mskcc'))).toEqual([]);
  });
});
