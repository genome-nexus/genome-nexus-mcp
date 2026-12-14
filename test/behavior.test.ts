// Behaviour snapshots (docs/process.md §5): what clients see — server instructions, tool names,
// descriptions and schemas, and the results of fixed calls on recorded fixtures — written to
// test/behavior/. CI fails on any difference; a PR that changes behaviour on purpose updates them
// with `npm run snapshots:update`, so its diff shows the change.
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { connect } from './support/mcp.js';

const snapshot = (name: string) => `./behavior/${name}.json`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Fixed calls, each answered from fixtures or without upstream. */
const CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'q01-genomic-hgvs-grch37': { variant: '7:g.140453136A>T', genome_build: 'GRCh37' },
  'q02-genomic-hgvs-grch38': { variant: '7:g.140753336A>T', genome_build: 'GRCh38' },
  'coordinates-grch37': { variant: '17,7577120,7577120,C,T', genome_build: 'GRCh37' },
  'all-transcripts': { variant: '7:g.140453136A>T', genome_build: 'GRCh37', transcripts: 'all' },
  'uniprot-isoform': { variant: '7:g.140453136A>T', genome_build: 'GRCh37', isoform_source: 'uniprot' },
  intronic: { variant: '17:g.7578600G>A', genome_build: 'GRCh37' },
  'splice-site': { variant: '17:g.7578555C>T', genome_build: 'GRCh37' },
  intergenic: { variant: '13:g.55000000G>A', genome_build: 'GRCh37' },
  'q10-ref-mismatch': { variant: '7:g.140753336A>T', genome_build: 'GRCh37' },
  'missing-build': { variant: '7:g.140453136A>T' },
  'invalid-build': { variant: '7:g.140453136A>T', genome_build: 'hg19' },
  'unknown-argument': { variant: '7:g.140453136A>T', genome_build: 'GRCh37', fields: ['clinvar'] },
  'include-grch37': { variant: '17,7577120,7577120,C,T', genome_build: 'GRCh37', include: ['clinvar', 'hotspots'] },
  'include-grch38': { variant: '7:g.140753336A>T', genome_build: 'GRCh38', include: ['clinvar', 'hotspots'] },
  'include-more-grch37': { variant: '7:g.140453139G>A', genome_build: 'GRCh37', include: ['population_frequency', 'ptms', 'mutation_assessor'] },
  'unparseable-variant': { variant: 'BRAF is mutated', genome_build: 'GRCh37' },
  'gene-protein-default-build': { variant: 'BRAF V600E' },
  'gene-protein-grch38': { variant: 'BRAF V600E', genome_build: 'GRCh38', include: ['clinvar'] },
  'gene-cdna-grch37': { variant: 'BRAF c.1799T>A', genome_build: 'GRCh37' },
  'gene-protein-ambiguous-grch37': { variant: 'KRAS Q61H', genome_build: 'GRCh37', include: ['clinvar', 'hotspots'] },
  'transcript-refseq-grch37': { variant: 'NM_004333:c.1799T>A', genome_build: 'GRCh37' },
  'transcript-delins-grch38': { variant: 'ENST00000646891:c.1799_1800delinsAA', genome_build: 'GRCh38', include: ['clinvar'] },
  'transcript-unknown-grch37': { variant: 'ENST00000646891.2:c.1799T>A', genome_build: 'GRCh37' },
  'rsid-alleles-grch37': { variant: 'rs113488022', genome_build: 'GRCh37' },
  'rsid-insertion-grch37': { variant: 'rs80357906', genome_build: 'GRCh37' },
};

/** Fixed get_server_info calls, with the environment each runs in. */
const INFO_CALLS: Readonly<Record<string, { args: Record<string, unknown>; env: Record<string, string> }>> = {
  'both-builds': { args: {}, env: {} },
  'grch38-disabled': { args: {}, env: { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' } },
  'unknown-argument': { args: { build: 'GRCh37' }, env: {} },
};

/** Fixed get_cancer_hotspots calls. */
const HOTSPOT_CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'braf-grch37': { gene: 'BRAF', genome_build: 'GRCh37' },
  'braf-grch38': { gene: 'BRAF', genome_build: 'GRCh38' },
  'no-hotspots-grch37': { gene: 'TTN', genome_build: 'GRCh37' },
  'unknown-gene-grch37': { gene: 'NOTAGENE1', genome_build: 'GRCh37' },
};

/** Fixed find_variants calls. */
const FIND_CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'braf-grch38': { query: 'BRAF V600E', genome_build: 'GRCh38' },
  'search-grch37': { query: 'KRAS Q61H', genome_build: 'GRCh37' },
  'none-grch37': { query: 'BRAF V9999E', genome_build: 'GRCh37' },
};

/** Fixed annotate_variants_batch calls, the same as test/batch.test.ts records. */
const BATCH_CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'mixed-grch37': {
    variants: ['7:g.140453136A>T', 'not a variant', '12,25398284,25398284,C,T', 'BRAF V600E', '7:g.140453136C>T', '7,55242465,55242479,GGAATTAAGAGAAGC,-'],
    genome_build: 'GRCh37',
    include: ['population_frequency'],
  },
  grch38: { variants: ['7:g.140753336A>T', 'BRAF V600E'], genome_build: 'GRCh38' },
};

/** Fixed get_protein_domains calls. */
const DOMAIN_CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'braf-grch37': { gene: 'BRAF', genome_build: 'GRCh37' },
  'transcript-grch38': { transcript_id: 'ENST00000288602', genome_build: 'GRCh38' },
  'no-protein-grch37': { gene: 'MALAT1', genome_build: 'GRCh37' },
  'no-domains-grch38': { transcript_id: 'ENST00000714358', genome_build: 'GRCh38' },
  'unknown-transcript-grch37': { transcript_id: 'ENST00000000001', genome_build: 'GRCh37' },
};

/** Fixed lookup_gene calls. */
const GENE_CALLS: Readonly<Record<string, Record<string, unknown>>> = {
  'braf-grch38': { gene: 'BRAF', genome_build: 'GRCh38' },
  'entrez-grch37': { gene: '7157', genome_build: 'GRCh37' },
  'unknown-entrez-grch37': { gene: '999999999', genome_build: 'GRCh37' },
};

describe('behaviour snapshots', () => {
  it('server instructions and tools', async () => {
    const client = await connect();
    const listed = { instructions: client.getInstructions(), ...(await client.listTools()) };
    await expect(json(listed)).toMatchFileSnapshot(snapshot('tools'));
  });

  it('server instructions with GRCh38 turned off', async () => {
    const client = await connect({ GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' });
    await expect(json({ instructions: client.getInstructions() })).toMatchFileSnapshot(snapshot('instructions-grch38-disabled'));
  });

  it.each(Object.entries(CALLS))('annotate_variant: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'annotate_variant', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`annotate_variant/${name}`));
  });

  it.each(Object.entries(INFO_CALLS))('get_server_info: %s', async (name, { args, env }) => {
    const client = await connect(env);
    const result = await client.callTool({ name: 'get_server_info', arguments: args });
    await expect(json({ arguments: args, env, result })).toMatchFileSnapshot(snapshot(`get_server_info/${name}`));
  });

  it.each(Object.entries(HOTSPOT_CALLS))('get_cancer_hotspots: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'get_cancer_hotspots', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`get_cancer_hotspots/${name}`));
  });

  it.each(Object.entries(GENE_CALLS))('lookup_gene: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'lookup_gene', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`lookup_gene/${name}`));
  });

  it.each(Object.entries(FIND_CALLS))('find_variants: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'find_variants', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`find_variants/${name}`));
  });

  it.each(Object.entries(BATCH_CALLS))('annotate_variants_batch: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'annotate_variants_batch', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`annotate_variants_batch/${name}`));
  });

  it.each(Object.entries(DOMAIN_CALLS))('get_protein_domains: %s', async (name, args) => {
    const client = await connect();
    const result = await client.callTool({ name: 'get_protein_domains', arguments: args });
    await expect(json({ arguments: args, result })).toMatchFileSnapshot(snapshot(`get_protein_domains/${name}`));
  });

  it('has no snapshot file that no test writes', () => {
    const dir = fileURLToPath(new URL('./behavior', import.meta.url));
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => relative(dir, join(e.parentPath, e.name)))
      .sort();
    const expected = [
      'tools.json',
      'instructions-grch38-disabled.json',
      ...Object.keys(CALLS).map((name) => join('annotate_variant', `${name}.json`)),
      ...Object.keys(INFO_CALLS).map((name) => join('get_server_info', `${name}.json`)),
      ...Object.keys(HOTSPOT_CALLS).map((name) => join('get_cancer_hotspots', `${name}.json`)),
      ...Object.keys(GENE_CALLS).map((name) => join('lookup_gene', `${name}.json`)),
      ...Object.keys(DOMAIN_CALLS).map((name) => join('get_protein_domains', `${name}.json`)),
      ...Object.keys(FIND_CALLS).map((name) => join('find_variants', `${name}.json`)),
      ...Object.keys(BATCH_CALLS).map((name) => join('annotate_variants_batch', `${name}.json`)),
    ];
    expect(files).toEqual(expected.sort());
  });
});
