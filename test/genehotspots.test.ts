// get_cancer_hotspots (spec A18) on recorded upstream responses (re-record: npm run fixtures:record), plus
// fakes for failures.
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { geneHotspots, type GeneHotspotsArgs } from '../src/genehotspots.js';
import { replayFetch } from './support/replay.js';

function hotspots(args: GeneHotspotsArgs, env: Record<string, string> = {}, fetch: FetchLike = replayFetch()) {
  const config = loadConfig(env);
  return geneHotspots(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, callDeadline(60_000));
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

describe('get_cancer_hotspots on recorded responses (A18)', () => {
  it("lists BRAF's hotspots on GRCh37, with no numbering note on the selected transcript's (A18, E1, E2)", async () => {
    const r = await hotspots({ gene: 'BRAF', genome_build: 'GRCh37' });
    expect(r.gene).toBe('BRAF');
    const v600 = r.hotspots.find((h) => h.residue === 'V600' && h.type === 'single residue');
    expect(v600).toMatchObject({ transcript_id: 'ENST00000288602', numbering_note: null });
    expect(v600?.tumor_count).toBeGreaterThan(100);
    expect(r.note).toBeNull();
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, upstream_host: 'www.genomenexus.org', transcript_id: 'ENST00000288602', isoform_source: 'mskcc', data_notes: [] });
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Cancer Hotspots', '3D Hotspots']);
    // BRAF's single-residue hits carry v2 and v3, so both are named, not /version's one (E2).
    expect(r.provenance.data_sources[0]?.version).toBe('v2, v3');
    // Every hotspot keyed to the selected transcript has no note; any other has one.
    for (const h of r.hotspots) expect(h.numbering_note === null).toBe(h.transcript_id === 'ENST00000288602');
  });

  it('notes on every hotspot on GRCh38 that its numbering may differ, and warns (A18, B8, E3, F17)', async () => {
    const r = await hotspots({ gene: 'BRAF', genome_build: 'GRCh38' });
    expect(r.hotspots.some((h) => h.residue === 'V600')).toBe(true);
    // Both transcripts are named: the hotspot's and the selected one (E3).
    for (const h of r.hotspots) {
      expect(h.numbering_note).toBe(
        `On GRCh38 the transcript record can't show which version of ${h.transcript_id ?? ''} this hotspot's numbering uses, so it may differ. It is keyed to ${h.transcript_id ?? ''}, not the mskcc transcript ENST00000646891.`,
      );
    }
    expect(r.warnings).toEqual([
      "On GRCh38, hotspot residues may be numbered differently from the transcripts they are keyed to (ENST00000288602) and from the mskcc transcript ENST00000646891: the transcript record can't show which version the hotspot data uses (for example, BRAF's ENST00000288602 annotates V600E as V640E there, while its hotspots use V600).",
    ]);
    expect(r.provenance.data_notes.join(' ')).toContain('GRCh38 results come from older Genome Nexus server software');
  });

  it('notes hotspots keyed to another transcript than the selected one on GRCh37 (A18, E3)', async () => {
    // KRAS's hotspots are keyed to ENST00000311936 (mskcc's transcript); uniprot's is ENST00000256078.
    const r = await hotspots({ gene: 'KRAS', genome_build: 'GRCh37', isoform_source: 'uniprot' });
    expect(r.hotspots.length).toBeGreaterThan(0);
    for (const h of r.hotspots) {
      expect(h.transcript_id).toBe('ENST00000311936');
      expect(h.numbering_note).toContain('not the uniprot transcript ENST00000256078');
    }
    expect(r.warnings.join(' ')).toContain('may number residues differently');
  });

  it('notes on GRCh38 even when a hotspot is keyed to the selected transcript, naming it once (A18, E3)', async () => {
    const r = await hotspots({ gene: 'BRAF', genome_build: 'GRCh38', isoform_source: 'uniprot' });
    expect(r.provenance.transcript_id).toBe('ENST00000288602');
    expect(r.hotspots.length).toBeGreaterThan(0);
    for (const h of r.hotspots) {
      expect(h.numbering_note).toBe("On GRCh38 the transcript record can't show which version of ENST00000288602 this hotspot's numbering uses, so it may differ.");
    }
    expect(r.warnings).toEqual([
      "On GRCh38, hotspot residues may be numbered differently from the transcripts they are keyed to (ENST00000288602): the transcript record can't show which version the hotspot data uses (for example, BRAF's ENST00000288602 annotates V600E as V640E there, while its hotspots use V600).",
    ]);
  });

  it('gives no numbering note on GRCh37 when the hotspots are keyed to the selected transcript (A18)', async () => {
    const r = await hotspots({ gene: 'KRAS', genome_build: 'GRCh37' });
    expect(r.hotspots.length).toBeGreaterThan(0);
    for (const h of r.hotspots) expect(h.numbering_note).toBeNull();
    expect(r.warnings).toEqual([]);
  });

  it('returns an empty list with a note for a gene with no hotspots (E9)', async () => {
    const r = await hotspots({ gene: 'TTN', genome_build: 'GRCh37' });
    expect(r.hotspots).toEqual([]);
    expect(r.note).toBe("No cancer hotspots are keyed to any of TTN's transcripts on GRCh37.");
    expect(r.warnings).toEqual([]);
  });

  it('uses the default build and reports the official symbol for a synonym (B3, F23)', async () => {
    const r = await hotspots({ gene: 'p53' });
    expect(r.gene).toBe('TP53');
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
    expect(r.warnings).toContain('Genome Nexus resolved the gene symbol p53 to TP53.');
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND naming the build for an unknown gene on %s (I7, B4)', async (build) => {
    const e = await failure(hotspots({ gene: 'NOTAGENE1', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Genome Nexus on ${build} has no transcript for gene symbol NOTAGENE1: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.`);
    expect(e.details).toMatchObject({ build, buildDefaulted: false });
  });
});

describe('get_cancer_hotspots failures', () => {
  it("fails with UPSTREAM_ERROR, asking for no hotspots, when upstream's transcript ID isn't an Ensembl one (X1)", async () => {
    // Faked: recorded IDs are all ENST and 11 digits; one with '/' can't be made to come back on demand.
    const asked: string[] = [];
    const fetch: FetchLike = (url) => {
      const u = new URL(url);
      asked.push(u.pathname);
      if (u.pathname.startsWith('/ensembl/canonical-transcript/')) return Promise.resolve(new Response(JSON.stringify({ transcriptId: 'ENST1/../x', proteinId: null, hugoSymbols: ['BRAF'] }), { status: 200 }));
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    const e = await failure(hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect([e.code, e.message]).toEqual(['UPSTREAM_ERROR', 'Genome Nexus (GRCh37) gave no usable mskcc transcript for gene BRAF. Try again later.']);
    expect(asked.some((p) => p.startsWith('/cancer_hotspots') || p.startsWith('/ensembl/transcript'))).toBe(false);
  });

  it('fails the call, naming the build, when the hotspot request fails (E5, B4)', async () => {
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) => (new URL(url).pathname === '/cancer_hotspots/transcript' ? Promise.resolve(new Response('', { status: 503 })) : replay(url, init));
    const e = await failure(hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details).toMatchObject({ status: 503, build: 'GRCh37', buildDefaulted: false });
  });

  it.each([
    ['an object', '{}'],
    ['a transcript with no hotspot list', '[{"transcriptId":"ENST00000288602"}]'],
  ])('fails the call rather than report none found when the hotspot answer is %s (E9)', async (_, answer) => {
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) =>
      new URL(url).pathname === '/cancer_hotspots/transcript' ? Promise.resolve(new Response(answer, { status: 200, headers: { 'content-type': 'application/json' } })) : replay(url, init);
    const e = await failure(hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toBe("Genome Nexus for GRCh37 answered the hotspot request in an unexpected form, so BRAF's hotspots are unavailable. Try again later.");
    expect(e.details).toMatchObject({ build: 'GRCh37', buildDefaulted: false });
  });

  it("still queries the selected transcript when the gene's transcript list is empty (A18)", async () => {
    const replay = replayFetch();
    const bodies: unknown[] = [];
    const fetch: FetchLike = (url, init) => {
      const p = new URL(url).pathname;
      if (p === '/ensembl/transcript') return Promise.resolve(new Response('[]', { status: 200 }));
      if (p === '/cancer_hotspots/transcript') {
        bodies.push(JSON.parse(String(init.body)));
        return Promise.resolve(new Response('[{"transcriptId":"ENST00000288602","hotspots":[]}]', { status: 200 }));
      }
      return replay(url, init);
    };
    const r = await hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch);
    expect(bodies).toEqual([['ENST00000288602']]);
    expect(r.hotspots).toEqual([]);
  });

  it("fails the call with UPSTREAM_TIMEOUT when the hotspot request hasn't finished by the call's deadline (E5b)", async () => {
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) =>
      new URL(url).pathname === '/cancer_hotspots/transcript'
        ? new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
        : replay(url, init);
    const config = loadConfig({});
    const e = await failure(geneHotspots(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, { gene: 'BRAF', genome_build: 'GRCh37' }, callDeadline(300)));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
    expect(e.details).toMatchObject({ build: 'GRCh37' });
  });

  it("asks for the gene's transcripts by the caller's symbol when upstream's isn't a valid symbol (X1)", async () => {
    const replay = replayFetch();
    const asked: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/ensembl/transcript') asked.push(u.searchParams.get('hugoSymbol') ?? '');
      const r = await replay(url, init);
      if (!u.pathname.startsWith('/ensembl/canonical-transcript/')) return r;
      const body = (await r.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, hugoSymbols: ['BRAF/../x'] }), { status: 200 });
    };
    const r = await hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch);
    expect(asked).toEqual(['BRAF']);
    // The symbol used is the caller's, so nothing was resolved.
    expect(r.gene).toBe('BRAF');
    expect(r.warnings.join(' ')).not.toContain('resolved');
  });

  it("fails the call when the gene's transcript list isn't a list", async () => {
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) =>
      new URL(url).pathname === '/ensembl/transcript' ? Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) : replay(url, init);
    const e = await failure(hotspots({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.message).toBe("Genome Nexus for GRCh37 answered the request for the gene's transcripts in an unexpected form, so BRAF's hotspots are unavailable. Try again later.");
  });

  it('returns BUILD_UNAVAILABLE for a turned-off build (B9)', async () => {
    const e = await failure(hotspots({ gene: 'BRAF', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, () => Promise.reject(new Error('called'))));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
  });
});
