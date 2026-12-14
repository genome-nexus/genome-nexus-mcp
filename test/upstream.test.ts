// The client against recorded upstream responses (re-record: npm run fixtures:record).
// Assertions use only fields that shouldn't drift; GRCh38 results can change (F21).
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, path, type Deadline } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { replayFetch } from './support/replay.js';

const client = new GenomeNexusClient(loadConfig({}), { fetch: replayFetch(), retryDelayMs: 0 });
const call = (): Deadline => callDeadline(60_000);
const summaryQuery = { isoformOverrideSource: 'mskcc', fields: 'annotation_summary' };

interface Annotation {
  variant: string;
  successfully_annotated: boolean;
  errorMessage?: string;
  annotation_summary?: { transcriptConsequenceSummary?: { hgvspShort?: string; transcriptId?: string } };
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

describe('upstream fixtures', () => {
  it.each(['GRCh37', 'GRCh38'] as const)('reads %s /version', async (build) => {
    const version = (await client.version(build, call())) as { genomeNexus?: { server?: { version?: unknown } } };
    expect(typeof version.genomeNexus?.server?.version).toBe('string');
  });

  it('annotates an encoded genomic HGVS on GRCh37 with the MSK isoform', async () => {
    const a = (await client.request('GRCh37', { path: path`/annotation/${'7:g.140453136A>T'}`, query: summaryQuery }, call())) as Annotation;
    expect(a.successfully_annotated).toBe(true);
    expect(a.annotation_summary?.transcriptConsequenceSummary?.hgvspShort).toBe('p.V600E');
    expect(a.annotation_summary?.transcriptConsequenceSummary?.transcriptId).toBe('ENST00000288602');
  });

  // BRAF V600E on each build, then the same change at the other build's position.
  it.each([
    ['GRCh37', '7:g.140453136A>T', '7:g.140753336A>T'],
    ['GRCh38', '7:g.140753336A>T', '7:g.140453136A>T'],
  ] as const)('reports %s batch items one by one; a wrong-build item fails without saying why (F5, F24)', async (build, right, wrong) => {
    const rows = (await client.request(build, { method: 'POST', path: path`/annotation`, query: summaryQuery, body: [right, wrong] }, call())) as Annotation[];
    expect(rows.map((r) => r.successfully_annotated)).toEqual([true, false]);
    // The single GET says "Reference allele … does not match"; the batch says only this, and spec
    // E7 matches on its form, so the exact text is pinned (F24).
    expect(rows[1]?.errorMessage).toBe(`Error from VEP for: ${wrong}`);
  });

  // Spec I7: each lookup endpoint says "unknown" its own way, and an unknown route looks like the first.
  describe.each(['GRCh37', 'GRCh38'] as const)('%s not-found responses (F23, F24)', (build) => {
    it.each([
      ['an unknown gene symbol', path`/ensembl/canonical-gene/hgnc/${'NOTAGENE'}`],
      ['an unknown Entrez gene ID', path`/ensembl/canonical-gene/entrez/${'999999999'}`],
      ['an unknown route', path`/no/such/route`],
    ])('gets 404 with an empty body for %s', async (_what, p) => {
      const e = await failure(client.request(build, { path: p }, call()));
      expect(e.code).toBe('UPSTREAM_ERROR');
      expect(e.details).toEqual({ status: 404 });
    });

    it('gets 404 JSON for an unknown gene on the canonical-transcript endpoint', async () => {
      const e = await failure(
        client.request(build, { path: path`/ensembl/canonical-transcript/hgnc/${'NOTAGENE'}`, query: { isoformOverrideSource: 'mskcc' } }, call()),
      );
      expect(e.code).toBe('UPSTREAM_ERROR');
      expect(e.details.status).toBe(404);
      expect(e.details.upstreamText).toContain('Ensembl transcript not found: NOTAGENE');
    });

    it('gets an empty 200 body for an unknown transcript', async () => {
      const t = await client.request(build, { path: path`/ensembl/transcript/${'ENST00000999999'}`, allowEmpty: true }, call());
      expect(t).toBeNull();
    });

    // So the endpoint can't tell an unknown protein ID from a known one, and I7's lookup reads transcript IDs only.
    it('gets an empty 200 body for a known protein ID', async () => {
      const t = await client.request(build, { path: path`/ensembl/transcript/${'ENSP00000288602'}`, allowEmpty: true }, call());
      expect(t).toBeNull();
    });
  });

  it('resolves a gene synonym to the official symbol (F23)', async () => {
    const g = (await client.request('GRCh37', { path: path`/ensembl/canonical-gene/hgnc/${'BRAF1'}` }, call())) as { hugoSymbol?: string };
    expect(g.hugoSymbol).toBe('BRAF');
  });
});
