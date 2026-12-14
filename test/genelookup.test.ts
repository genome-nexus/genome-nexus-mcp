// lookup_gene (spec A16) on recorded upstream responses (re-record: npm run fixtures:record), plus fakes for
// failures.
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { lookupGene, type LookupGeneArgs } from '../src/genelookup.js';
import { replayFetch } from './support/replay.js';

function lookup(args: LookupGeneArgs, env: Record<string, string> = {}, fetch: FetchLike = replayFetch(), ms = 60_000) {
  const config = loadConfig(env);
  return lookupGene(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, callDeadline(ms));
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

/** Replays, except requests `answer` handles: a Response, or 'hang' for one that waits for the call's deadline. */
function faking(answer: (u: URL) => Response | 'hang' | null): FetchLike {
  const replay = replayFetch();
  return (url, init) => {
    const a = answer(new URL(url));
    if (a === 'hang') return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
    return a === null ? replay(url, init) : Promise.resolve(a);
  };
}
const isTranscript = (u: URL, source: string) => u.pathname.startsWith('/ensembl/canonical-transcript/') && u.searchParams.get('isoformOverrideSource') === source;

describe('lookup_gene on recorded responses (A16)', () => {
  it("gives BRAF's IDs and mskcc transcript on GRCh37, with no reference transcript when uniprot's is the same (A16, E1, E2)", async () => {
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh37' });
    expect(r.gene).toEqual({ symbol: 'BRAF', entrez_gene_id: '673', ensembl_gene_id: 'ENSG00000157764' });
    expect(r.transcript).toEqual({ transcript_id: 'ENST00000288602', protein_id: 'ENSP00000288602', refseq_mrna_id: 'NM_004333', protein_length: 766 });
    expect(r.reference_transcript).toBeNull();
    expect(r.warnings).toEqual([]);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, upstream_host: 'www.genomenexus.org', transcript_id: 'ENST00000288602', isoform_source: 'mskcc', data_notes: [] });
    expect(r.provenance.data_sources).toEqual([
      { source: 'Ensembl', version: null, licence_url: 'https://www.ensembl.org/info/about/legal/disclaimer.html' },
      { source: 'HGNC', version: expect.stringMatching(/^hgnc_v/) as unknown as string, licence_url: 'https://www.genenames.org/about/license/' },
    ]);
  });

  it("returns uniprot's transcript as the reference on GRCh38, where it differs, with a note and a warning (q04: A16, A8, E3, B8)", async () => {
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh38' });
    expect(r.transcript).toMatchObject({ transcript_id: 'ENST00000646891', protein_id: 'ENSP00000493543', protein_length: 766 });
    expect(r.reference_transcript).toMatchObject({ transcript_id: 'ENST00000288602', protein_id: 'ENSP00000288602', protein_length: 806, isoform_source: 'uniprot' });
    const note =
      "The reference transcript ENST00000288602 (uniprot, upstream's default) differs from the mskcc transcript ENST00000646891: protein positions on it may be numbered differently. Its protein is 806 residues long, against 766.";
    expect(r.reference_transcript?.note).toBe(note);
    expect(r.warnings).toEqual([note]);
    expect(r.provenance.data_notes.join(' ')).toContain('GRCh38 results come from older Genome Nexus server software');
  });

  it('takes mskcc as the reference when uniprot is selected (A16, A8)', async () => {
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh38', isoform_source: 'uniprot' });
    expect(r.transcript.transcript_id).toBe('ENST00000288602');
    expect(r.reference_transcript).toMatchObject({ transcript_id: 'ENST00000646891', isoform_source: 'mskcc' });
    expect(r.reference_transcript?.note).toContain('(mskcc) differs from the uniprot transcript ENST00000288602');
  });

  it("gives TP53's protein length on GRCh37 (q13)", async () => {
    const r = await lookup({ gene: 'TP53', genome_build: 'GRCh37' });
    expect(r.transcript).toMatchObject({ transcript_id: 'ENST00000269305', protein_length: 393 });
  });

  it.each(['GRCh37', 'GRCh38'] as const)('looks up an Entrez gene ID on %s (A16)', async (build) => {
    const r = await lookup({ gene: '7157', genome_build: build });
    expect(r.gene).toEqual({ symbol: 'TP53', entrez_gene_id: '7157', ensembl_gene_id: 'ENSG00000141510' });
    expect(r.transcript.transcript_id).toBe('ENST00000269305');
    expect(r.warnings).toEqual([]);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('gives null protein fields for a gene with no protein on %s (A16)', async (build) => {
    // Recorded: canonical-transcript leaves out proteinId, refseqMrnaId and proteinLength for MALAT1.
    const r = await lookup({ gene: 'MALAT1', genome_build: build });
    expect(r.gene.symbol).toBe('MALAT1');
    expect(r.transcript).toEqual({ transcript_id: 'ENST00000534336', protein_id: null, refseq_mrna_id: null, protein_length: null });
  });

  it('uses the default build and reports the official symbol for a synonym (B3, F23)', async () => {
    const r = await lookup({ gene: 'p53' });
    expect(r.gene.symbol).toBe('TP53');
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
    expect(r.warnings).toEqual(['Genome Nexus resolved the gene symbol p53 to TP53.']);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND naming the symbol and build for an unknown symbol on %s (I7, B4)', async (build) => {
    const e = await failure(lookup({ gene: 'NOTAGENE1', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Gene symbol NOTAGENE1 is not known to Genome Nexus on ${build}. Check the symbol and the build: give the official HGNC symbol.`);
    expect(e.details).toMatchObject({ status: 404, build, buildDefaulted: false });
  });

  it("returns NOT_FOUND saying to check the build for a gene known on one build only: LINC00473, transcript-less on GRCh38 (I7, E4)", async () => {
    // Recorded: on GRCh38 canonical-gene knows LINC00473 but canonical-transcript answers 404 for mskcc and uniprot alike;
    // on GRCh37 both sources give its transcript. So the message points to the build, not to the other isoform source.
    for (const isoform_source of ['mskcc', 'uniprot'] as const) {
      const e = await failure(lookup({ gene: 'LINC00473', genome_build: 'GRCh38', isoform_source }));
      expect([isoform_source, e.code, e.message]).toEqual([isoform_source, 'NOT_FOUND', `Genome Nexus on GRCh38 knows gene LINC00473 but has no ${isoform_source} transcript for it. Check the build.`]);
      expect(e.details).toMatchObject({ build: 'GRCh38', buildDefaulted: false });
    }
    const r = await lookup({ gene: 'LINC00473', genome_build: 'GRCh37' });
    expect(r.gene.symbol).toBe('LINC00473');
    expect(r.transcript.transcript_id).toMatch(/^ENST[0-9]{11}$/);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND naming the Entrez ID and build for an unknown Entrez ID on %s (I7, B4)', async (build) => {
    const e = await failure(lookup({ gene: '999999999', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Entrez gene ID 999999999 is not known to Genome Nexus on ${build}. Check the ID and the build, or give the official HGNC symbol.`);
  });
});

describe('lookup_gene failures', () => {
  it('reads a 404 with a body from canonical-gene, or an empty 404 from canonical-transcript, as UPSTREAM_ERROR (I7, E5a)', async () => {
    for (const [where, body] of [
      ['/ensembl/canonical-gene/', '{"message":"something else"}'],
      ['/ensembl/canonical-transcript/', ''],
    ] as const) {
      const fetch = faking((u) => (u.pathname.startsWith(where) ? new Response(body, { status: 404 }) : null));
      const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
      expect([where, e.code]).toEqual([where, 'UPSTREAM_ERROR']);
      expect(e.details).toMatchObject({ status: 404, build: 'GRCh37' });
    }
  });

  it("returns NOT_FOUND when canonical-transcript doesn't know the symbol canonical-gene gave (I7)", async () => {
    const fetch = faking((u) =>
      isTranscript(u, 'mskcc') ? new Response(JSON.stringify({ message: `Ensembl transcript not found: ${u.pathname.split('/').pop() ?? ''}` }), { status: 404 }) : null,
    );
    const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe('Genome Nexus on GRCh37 knows gene BRAF but has no mskcc transcript for it. Check the build.');
    const byId = await failure(lookup({ gene: '7157', genome_build: 'GRCh37' }, {}, fetch));
    expect(byId.message).toBe('Genome Nexus on GRCh37 knows gene 7157 (TP53) but has no mskcc transcript for it. Check the build.');
  });

  it('reads a non-JSON 200 from canonical-gene as UPSTREAM_NON_JSON (E6)', async () => {
    for (const body of ['', '<!doctype html><html></html>']) {
      const fetch = faking((u) => (u.pathname.startsWith('/ensembl/canonical-gene/') ? new Response(body, { status: 200 }) : null));
      const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
      expect([body, e.code]).toEqual([body, 'UPSTREAM_NON_JSON']);
    }
  });

  it("fails rather than send upstream's symbol on when it isn't a valid symbol (X1)", async () => {
    const fetch = faking((u) =>
      u.pathname.startsWith('/ensembl/canonical-gene/') ? new Response(JSON.stringify({ hugoSymbol: 'BRAF/../x', entrezGeneId: '673', geneId: 'ENSG00000157764' }), { status: 200 }) : null,
    );
    const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toBe('Genome Nexus for GRCh37 gave no usable gene symbol for BRAF. Try again later.');
  });

  it("reports no Ensembl gene ID when canonical-gene's geneId isn't one, such as GRCh38's \"NaN\" for LINC00473 (A16)", async () => {
    // Faked: GRCh38's canonical-gene gives "NaN" for LINC00473 (recorded), but its transcript lookup fails there. Of 20
    // lncRNA genes probed live on GRCh38 (LINC00473, NEAT1, HOTAIR, PVT1, MEG3 and others), only LINC00473 gave "NaN",
    // so the transcript lookups here answer from BRAF's recordings.
    const fetch = faking((u) =>
      u.pathname.startsWith('/ensembl/canonical-gene/') ? new Response(JSON.stringify({ geneId: 'NaN', hugoSymbol: 'BRAF', entrezGeneId: '673' }), { status: 200 }) : null,
    );
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch);
    expect(r.gene).toEqual({ symbol: 'BRAF', entrez_gene_id: '673', ensembl_gene_id: null });
    expect(r.transcript.transcript_id).toBe('ENST00000288602');
  });

  it("reports no Entrez gene ID when canonical-gene's entrezGeneId isn't one (A16, #136)", async () => {
    // Faked: a search of every recorded fixture found no entrezGeneId that isn't digits.
    const fetch = faking((u) =>
      u.pathname.startsWith('/ensembl/canonical-gene/') ? new Response(JSON.stringify({ geneId: 'ENSG00000157764', hugoSymbol: 'BRAF', entrezGeneId: 'NaN' }), { status: 200 }) : null,
    );
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch);
    expect(r.gene).toEqual({ symbol: 'BRAF', entrez_gene_id: null, ensembl_gene_id: 'ENSG00000157764' });
    expect(r.transcript.transcript_id).toBe('ENST00000288602');
  });

  it('sends on a clone-based name as upstream records them, such as AC000111.3 (X1)', async () => {
    const asked: string[] = [];
    const fetch = faking((u) => {
      if (u.pathname.startsWith('/ensembl/canonical-gene/')) return new Response(JSON.stringify({ hugoSymbol: 'AC000111.3', entrezGeneId: null, geneId: 'ENSG00000000001' }), { status: 200 });
      if (u.pathname.startsWith('/ensembl/canonical-transcript/')) {
        asked.push(u.pathname);
        return new Response(JSON.stringify({ transcriptId: 'ENST00000000001', proteinId: null, hugoSymbols: ['AC000111.3'] }), { status: 200 });
      }
      return null;
    });
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch);
    expect(r.gene.symbol).toBe('AC000111.3');
    expect(asked).toContain('/ensembl/canonical-transcript/hgnc/AC000111.3');
  });

  it("returns the rest with a warning when the reference lookup fails, and doesn't fail the call (A16)", async () => {
    const fetch = faking((u) => (isTranscript(u, 'uniprot') ? new Response('', { status: 503 }) : null));
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh38' }, {}, fetch);
    expect(r.transcript.transcript_id).toBe('ENST00000646891');
    expect(r.reference_transcript).toBeNull();
    expect(r.warnings).toEqual([
      "The reference transcript (uniprot) wasn't checked: that request failed. Protein positions on it may be numbered differently from ENST00000646891.",
    ]);
  });

  it("returns the rest with a warning when the reference lookup hasn't finished at the call's deadline (A16, E5b)", async () => {
    const fetch = faking((u) => (isTranscript(u, 'uniprot') ? 'hang' : null));
    const r = await lookup({ gene: 'BRAF', genome_build: 'GRCh38' }, {}, fetch, 300);
    expect(r.transcript.transcript_id).toBe('ENST00000646891');
    expect(r.warnings).toEqual([
      "The reference transcript (uniprot) wasn't checked: that request didn't finish in time. Protein positions on it may be numbered differently from ENST00000646891.",
    ]);
  });

  it("fails the call with UPSTREAM_TIMEOUT when the selected transcript's lookup hasn't finished (E5b)", async () => {
    const fetch = faking((u) => (isTranscript(u, 'mskcc') ? 'hang' : null));
    const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh38' }, {}, fetch, 300));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(e.details).toMatchObject({ build: 'GRCh38' });
  });

  it('returns BUILD_UNAVAILABLE for a turned-off build (B9)', async () => {
    const e = await failure(lookup({ gene: 'BRAF', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, () => Promise.reject(new Error('called'))));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
  });
});
