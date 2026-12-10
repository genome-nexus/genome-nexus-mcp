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

  it('reports batch items one by one; a wrong-build item fails without saying why (F5, F24)', async () => {
    const rows = (await client.request(
      'GRCh37',
      { method: 'POST', path: path`/annotation`, query: summaryQuery, body: ['7:g.140453136A>T', '7:g.140753336A>T'] },
      call(),
    )) as Annotation[];
    expect(rows.map((r) => r.successfully_annotated)).toEqual([true, false]);
    // The single GET says "Reference allele … does not match"; the batch only says this (F24).
    expect(rows[1]?.errorMessage).toBe('Error from VEP for: 7:g.140753336A>T');
  });

  it('gets 404 with an empty body for an unknown gene symbol when asking for JSON (F24)', async () => {
    const e = await failure(client.request('GRCh37', { path: path`/ensembl/canonical-gene/hgnc/${'NOTAGENE'}` }, call()));
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details).toEqual({ status: 404 });
  });

  it('resolves a gene synonym to the official symbol (F23)', async () => {
    const g = (await client.request('GRCh37', { path: path`/ensembl/canonical-gene/hgnc/${'BRAF1'}` }, call())) as { hugoSymbol?: string };
    expect(g.hugoSymbol).toBe('BRAF');
  });

  it('gets an empty body for an unknown transcript (F23)', async () => {
    const t = await client.request('GRCh37', { path: path`/ensembl/transcript/${'ENST00000999999'}`, allowEmpty: true }, call());
    expect(t).toBeNull();
  });

  it('gets 404 JSON for an unknown gene on the canonical-transcript endpoint (F23)', async () => {
    const e = await failure(
      client.request('GRCh37', { path: path`/ensembl/canonical-transcript/hgnc/${'NOTAGENE'}`, query: { isoformOverrideSource: 'mskcc' } }, call()),
    );
    expect(e.code).toBe('UPSTREAM_ERROR');
    expect(e.details.status).toBe(404);
    expect(e.details.upstreamText).toContain('Ensembl transcript not found');
  });
});
