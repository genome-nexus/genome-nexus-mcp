// get_protein_domains (spec A17) on recorded upstream responses (re-record: npm run fixtures:record), plus fakes
// for failures and for answers no recording shows.
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { proteinDomains, type ProteinDomainsArgs } from '../src/domains.js';
import { GnError } from '../src/errors.js';
import { replayFetch } from './support/replay.js';

function domains(args: ProteinDomainsArgs, env: Record<string, string> = {}, fetch: FetchLike = replayFetch(), ms = 60_000) {
  const config = loadConfig(env);
  return proteinDomains(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, callDeadline(ms));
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
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const isTranscriptRecord = (u: URL) => u.pathname.startsWith('/ensembl/transcript/');
const isPfam = (u: URL) => u.pathname === '/pfam/domain';
const BRAF_RECORD = { transcriptId: 'ENST00000288602', hugoSymbols: ['BRAF'], proteinId: 'ENSP00000288602', proteinLength: 766 };

const BRAF_DOMAINS = [
  { accession: 'PF02196', name: 'RBD', description: 'Raf-like Ras-binding domain', start: 156, end: 227 },
  { accession: 'PF00130', name: 'C1_1', description: expect.any(String) as unknown as string, start: 235, end: 280 },
  { accession: 'PF07714', name: 'Pkinase_Tyr', description: 'Protein tyrosine kinase', start: 458, end: 712 },
];

describe('get_protein_domains on recorded responses (A17)', () => {
  it("gives the domains of BRAF's mskcc transcript on GRCh37, by start, with names from the Pfam endpoint (q12: A17, E2)", async () => {
    const r = await domains({ gene: 'BRAF', genome_build: 'GRCh37' });
    expect(r).toMatchObject({ gene: 'BRAF', transcript_id: 'ENST00000288602', protein_id: 'ENSP00000288602', protein_length: 766, note: null, warnings: [] });
    expect(r.domains).toEqual(BRAF_DOMAINS);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, upstream_host: 'www.genomenexus.org', transcript_id: 'ENST00000288602', isoform_source: 'mskcc', data_notes: [] });
    expect(r.provenance.data_sources).toEqual([
      { source: 'Ensembl', version: null, licence_url: 'https://www.ensembl.org/info/about/legal/disclaimer.html' },
      { source: 'Pfam', version: '32.0', licence_url: 'https://pfam-docs.readthedocs.io/en/latest/' },
    ]);
  });

  it("gives the mskcc transcript's domains on GRCh38, with B8's note (A17, B5, B8)", async () => {
    const r = await domains({ gene: 'BRAF', genome_build: 'GRCh38' });
    expect(r).toMatchObject({ transcript_id: 'ENST00000646891', protein_length: 766 });
    expect(r.domains?.map((d) => d.accession)).toEqual(['PF02196', 'PF00130', 'PF07714']);
    expect(r.provenance.data_notes.join(' ')).toContain('GRCh38 results come from older Genome Nexus server software');
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl', 'Pfam']);
  });

  it('takes a transcript ID, on the default build, with no isoform source (A17, B3, B5)', async () => {
    const r = await domains({ transcript_id: 'ENST00000288602' });
    expect(r).toMatchObject({ gene: 'BRAF', transcript_id: 'ENST00000288602', warnings: [] });
    expect(r.domains).toEqual(BRAF_DOMAINS);
    expect(r.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true, isoform_source: null });
  });

  it("reads a transcript ID in its own numbering: ENST00000288602 is 806 residues on GRCh38 (A17, F15)", async () => {
    const r = await domains({ transcript_id: 'ENST00000288602', genome_build: 'GRCh38' });
    expect(r.protein_length).toBe(806);
    expect(r.domains?.find((d) => d.accession === 'PF07714')).toMatchObject({ start: 497, end: 752 });
  });

  it.each(['6', '06'])('looks a versioned transcript ID up without its version, and says so (I7): version %s', async (v) => {
    const r = await domains({ transcript_id: `ENST00000288602.${v}`, genome_build: 'GRCh37' });
    expect(r.transcript_id).toBe('ENST00000288602');
    expect(r.warnings).toEqual([
      `ENST00000288602.${v} was looked up as ENST00000288602, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown.`,
    ]);
  });

  it('warns when the version upstream has differs from the one asked for (I7, E3)', async () => {
    // Recorded: GRCh37's ENST00000288602 is version 6.
    const r = await domains({ transcript_id: 'ENST00000288602.11', genome_build: 'GRCh37' });
    expect(r.warnings).toEqual([
      "ENST00000288602.11 was looked up as ENST00000288602, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown. Genome Nexus on GRCh37 has version 6 of ENST00000288602, not 11; residue numbers can differ between versions.",
    ]);
  });

  it("warns that the version can't be confirmed when upstream reports none (I7, E3)", async () => {
    // Recorded: GRCh38's transcript records carry no transcriptIdVersion.
    const r = await domains({ transcript_id: 'ENST00000288602.11', genome_build: 'GRCh38' });
    expect(r.protein_length).toBe(806);
    expect(r.warnings).toEqual([
      "ENST00000288602.11 was looked up as ENST00000288602, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown. Genome Nexus on GRCh38 reports no version for ENST00000288602, so it can't be confirmed to be version 11; residue numbers can differ between versions.",
    ]);
  });

  it.each([
    ['GRCh37', 'ENST00000576024', 31],
    ['GRCh38', 'ENST00000714358', 35],
  ] as const)('returns an empty list with a note for a protein-coding transcript with no domains on %s (E9)', async (build, id, length) => {
    // Recorded: upstream gives such a transcript `pfamDomains: [{}]`.
    const r = await domains({ transcript_id: id, genome_build: build });
    expect(r).toMatchObject({ gene: 'TP53', transcript_id: id, protein_length: length, domains: [], warnings: [] });
    expect(r.protein_id).toMatch(/^ENSP/);
    expect(r.note).toBe(`No Pfam domains are recorded for ${id} on ${build}.`);
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl']);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND naming the transcript ID and build for an unknown one on %s (I7, B4)', async (build) => {
    const e = await failure(domains({ transcript_id: 'ENST00000000001', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Transcript ENST00000000001 is not known to Genome Nexus on ${build}. Check the transcript ID and the build.`);
    expect(e.details).toMatchObject({ build, buildDefaulted: false });
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns NOT_FOUND naming the symbol and build for an unknown gene on %s (I7)', async (build) => {
    const e = await failure(domains({ gene: 'NOTAGENE1', genome_build: build }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe(`Genome Nexus on ${build} has no transcript for gene symbol NOTAGENE1: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.`);
  });

  it.each(['GRCh37', 'GRCh38'] as const)('returns an empty list with a note for a transcript with no protein on %s (E9)', async (build) => {
    // Recorded: MALAT1's transcript has no proteinId and no pfamDomains.
    for (const args of [{ gene: 'MALAT1' }, { transcript_id: 'ENST00000534336' }]) {
      const r = await domains({ ...args, genome_build: build });
      expect(r).toMatchObject({ gene: 'MALAT1', transcript_id: 'ENST00000534336', protein_id: null, domains: [], warnings: [] });
      expect(r.note).toBe('ENST00000534336 codes for no protein, so it has no Pfam domains.');
      expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl']);
    }
  });

  it('reports the official symbol for a synonym (F23)', async () => {
    const r = await domains({ gene: 'p53', genome_build: 'GRCh37' });
    expect(r.gene).toBe('TP53');
    expect(r.warnings).toEqual(['Genome Nexus resolved the gene symbol p53 to TP53.']);
  });
  // The transcript record is faked to list an accession Pfam doesn't have; the Pfam answer is recorded.
  it.each(['GRCh37', 'GRCh38'] as const)("keeps a domain the Pfam endpoint leaves out, with a null name and a warning, on %s", async (build) => {
    const fetch = faking((u) =>
      isTranscriptRecord(u)
        ? json({ ...BRAF_RECORD, pfamDomains: [{ pfamDomainId: 'PF07714', pfamDomainStart: 458, pfamDomainEnd: 712 }, { pfamDomainId: 'PF99999', pfamDomainStart: 10, pfamDomainEnd: 20 }, { pfamDomainStart: 30 }] })
        : null,
    );
    const r = await domains({ transcript_id: 'ENST00000288602', genome_build: build }, {}, fetch);
    expect(r.domains).toEqual([
      { accession: 'PF99999', name: null, description: null, start: 10, end: 20 },
      { accession: 'PF07714', name: 'Pkinase_Tyr', description: 'Protein tyrosine kinase', start: 458, end: 712 },
    ]);
    expect(r.warnings).toEqual([
      "1 of the transcript's Pfam domain entries has no accession and is left out.",
      "Genome Nexus's Pfam data has no entry for PF99999, so its name is unknown.",
    ]);
  });
});

describe('get_protein_domains on answers no recording shows', () => {
  it('returns an empty list with a note when the transcript has a protein and an empty domain list (E9)', async () => {
    const fetch = faking((u) => (isTranscriptRecord(u) ? json({ ...BRAF_RECORD, pfamDomains: [] }) : isPfam(u) ? new Response('', { status: 500 }) : null));
    const r = await domains({ transcript_id: 'ENST00000288602' }, {}, fetch);
    expect(r).toMatchObject({ domains: [], note: 'No Pfam domains are recorded for ENST00000288602 on GRCh37.', warnings: [] });
  });

  it('gives domains null with a warning when every domain entry lacks an accession', async () => {
    const fetch = faking((u) => (isTranscriptRecord(u) ? json({ ...BRAF_RECORD, pfamDomains: [{ pfamDomainStart: 1, pfamDomainEnd: 9 }, {}] }) : isPfam(u) ? new Response('', { status: 500 }) : null));
    const r = await domains({ transcript_id: 'ENST00000288602' }, {}, fetch);
    expect(r).toMatchObject({ domains: null, note: null });
    expect(r.warnings).toEqual(['Genome Nexus for GRCh37 gave Pfam domain entries for ENST00000288602 without accessions, so its domains are unavailable.']);
  });

  it('gives domains null with a warning, not an empty list, when a protein-coding transcript has no domain list', async () => {
    const fetch = faking((u) => (isTranscriptRecord(u) ? json(BRAF_RECORD) : null));
    const r = await domains({ transcript_id: 'ENST00000288602' }, {}, fetch);
    expect(r.domains).toBeNull();
    expect(r.note).toBeNull();
    expect(r.warnings).toEqual(['Genome Nexus for GRCh37 gave no Pfam domain list for ENST00000288602, which codes for a protein, so its domains are unavailable.']);
    expect(r.provenance.data_sources.map((s) => s.source)).toEqual(['Ensembl']);
  });

  it('sends each accession once to the Pfam endpoint', async () => {
    let sent: unknown;
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) => {
      const u = new URL(url);
      if (isTranscriptRecord(u)) return Promise.resolve(json({ ...BRAF_RECORD, pfamDomains: [{ pfamDomainId: 'PF00001', pfamDomainStart: 1, pfamDomainEnd: 5 }, { pfamDomainId: 'PF00001', pfamDomainStart: 9, pfamDomainEnd: 15 }] }));
      if (isPfam(u)) {
        sent = JSON.parse(String(init.body));
        return Promise.resolve(json([{ pfamAccession: 'PF00001', name: 'A', description: 'B' }]));
      }
      return replay(url, init);
    };
    const r = await domains({ transcript_id: 'ENST00000288602' }, {}, fetch);
    expect(sent).toEqual(['PF00001']);
    expect(r.domains?.map((d) => [d.name, d.start])).toEqual([['A', 1], ['A', 9]]);
  });

  it('fails with UPSTREAM_ERROR when the Pfam endpoint answers with something other than a list', async () => {
    const fetch = faking((u) => (isPfam(u) ? json({ pfamAccession: 'PF07714' }) : null));
    const e = await failure(domains({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.message).toBe('Genome Nexus for GRCh37 answered the Pfam request in an unexpected form, so the domain names are unavailable. Try again later.');
    expect(e.details).toMatchObject({ build: 'GRCh37' });
  });

  it('fails with the E4 code when the Pfam request fails (E5)', async () => {
    const fetch = faking((u) => (isPfam(u) ? new Response('', { status: 503 }) : null));
    const e = await failure(domains({ gene: 'BRAF', genome_build: 'GRCh38' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details).toMatchObject({ status: 503, build: 'GRCh38' });
  });

  it("fails with UPSTREAM_TIMEOUT when a request hasn't finished at the call's deadline (E5b)", async () => {
    const fetch = faking((u) => (isPfam(u) ? 'hang' : null));
    const e = await failure(domains({ gene: 'BRAF', genome_build: 'GRCh37' }, {}, fetch, 300));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('reads a 404 from the transcript lookup as UPSTREAM_ERROR, not an unknown ID (I7, E5a)', async () => {
    const fetch = faking((u) => (isTranscriptRecord(u) ? new Response('', { status: 404 }) : null));
    const e = await failure(domains({ transcript_id: 'ENST00000288602' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_ERROR');
  });

  it('returns BUILD_UNAVAILABLE for a turned-off build (B9)', async () => {
    const e = await failure(domains({ gene: 'BRAF', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, () => Promise.reject(new Error('called'))));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
  });
});
