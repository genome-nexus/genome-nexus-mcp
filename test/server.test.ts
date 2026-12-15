// The MCP server through a real MCP client over an in-memory transport, on recorded upstream
// responses (re-record: npm run fixtures:record) and fakes.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { annotateVariant, type AnnotateArgs, type Annotation } from '../src/annotate.js';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { start } from '../src/main.js';
import { INCLUDES } from '../src/enrich.js';
import { annotateVariantInput, annotateVariantOutput, getCancerHotspotsInput, getCancerHotspotsOutput, getServerInfoInput, getServerInfoOutput, lookupGeneInput, lookupGeneOutput } from '../src/schemas.js';
import { ANNOTATE_VARIANT_DESCRIPTION, FIND_VARIANTS_DESCRIPTION, GET_CANCER_HOTSPOTS_DESCRIPTION, GET_PROTEIN_DOMAINS_DESCRIPTION, GET_SERVER_INFO_DESCRIPTION, LOOKUP_GENE_DESCRIPTION, createServer, failure, serverInstructions } from '../src/server.js';
import { getProteinDomainsInput, getProteinDomainsOutput } from '../src/domainschemas.js';
import { findVariantsInput, findVariantsOutput } from '../src/variantschemas.js';
import { ANNOTATE_VARIANTS_BATCH_DESCRIPTION, annotateVariantsBatchInput, annotateVariantsBatchOutput } from '../src/batchschemas.js';
import { replayFetch } from './support/replay.js';

async function connect(env: Record<string, string> = {}, fetch: FetchLike = replayFetch()) {
  const config = loadConfig(env);
  const server = createServer(config, new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

async function call(args: Record<string, unknown>, env?: Record<string, string>, fetch?: FetchLike): Promise<CallToolResult> {
  const client = await connect(env, fetch);
  return (await client.callTool({ name: 'annotate_variant', arguments: args })) as CallToolResult;
}

const texts = (r: CallToolResult) => r.content.map((c) => (c.type === 'text' ? c.text : ''));

/** A fetch that must not be called. */
const noUpstream: FetchLike = () => Promise.reject(new Error('upstream was called'));

describe('server', () => {
  it('says which question each include value answers, in the tool and parameter descriptions (A2)', async () => {
    const client = await connect({}, noUpstream);
    const { tools } = await client.listTools();
    const include = (tools[0]?.inputSchema.properties?.['include'] ?? {}) as { description?: string };
    const description = include.description ?? '';
    // Each description names exactly the values the schema offers, no leftover ones.
    const named = (text: string, re: RegExp) => [...new Set([...text.matchAll(re)].map((m) => m[1]))].sort();
    expect(named(ANNOTATE_VARIANT_DESCRIPTION, /"([a-z_]+)" (?:answers )?"/g)).toEqual([...INCLUDES].sort());
    expect(named(description, /"([a-z_]+)": /g)).toEqual([...INCLUDES].sort());
    for (const value of INCLUDES) {
      expect(ANNOTATE_VARIANT_DESCRIPTION, value).toMatch(new RegExp(`"${value}" (answers )?"[^"]+\\?"`));
      expect(description, value).toMatch(new RegExp(`"${value}": [a-z][^"]*?\\?`));
    }
  });

  it('states research use and the wrong-build risk in its instructions and the tool description (E8, B7)', async () => {
    const client = await connect({}, noUpstream);
    const instructions = serverInstructions(loadConfig({}));
    expect(client.getInstructions()).toBe(instructions);
    expect(instructions).toMatch(/^genome-nexus-mcp annotates human variants with the Genome Nexus API, on GRCh37 \(www\.genomenexus\.org\) and GRCh38 \(grch38\.genomenexus\.org\)\.\n/);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['annotate_variant', 'annotate_variants_batch', 'find_variants', 'get_cancer_hotspots', 'lookup_gene', 'get_protein_domains', 'get_server_info']);
    const tool = tools[0];
    expect(tool?.description).toBe(ANNOTATE_VARIANT_DESCRIPTION);
    for (const text of [instructions, ANNOTATE_VARIANT_DESCRIPTION]) {
      expect(text).toContain('For research use only; not a diagnostic device.');
      expect(text).toContain('a wrong build can annotate silently when the reference base happens to match');
    }
    // #111: short protein notation is the one-letter form annotate_variant returns.
    expect(instructions).toContain("Short protein notation is one-letter (p.G12D), as annotate_variant's protein_change gives it.");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    // The advertised schema is the one the handler validates with.
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(annotateVariantInput, { io: 'input', target: 'draft-7' })));
    expect(tool?.inputSchema.properties?.['genome_build']).toMatchObject({ enum: ['GRCh37', 'GRCh38'] });
    expect(tool?.inputSchema.required).toEqual(['variant']);
    expect(tool?.inputSchema['additionalProperties']).toBe(false);
    expect(tool?.outputSchema?.required).toEqual(expect.arrayContaining(['status', 'variant', 'warnings', 'provenance']));
  });

  it('returns structured content, a summary and the same JSON as text (q01)', async () => {
    const r = await call({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' });
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent as unknown as Annotation;
    expect(s.transcript).toMatchObject({ transcript_id: 'ENST00000288602', protein_change: 'p.V600E' });
    expect(s.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: false, isoform_source: 'mskcc' });
    const [summary, json] = texts(r);
    expect(summary).toBe('7:g.140453136A>T on GRCh37: BRAF p.V600E, missense_variant, on ENST00000288602 (mskcc).');
    expect(JSON.parse(json ?? '')).toEqual(s);
  });

  it('names the configured hosts and a turned-off build in the instructions (B9)', async () => {
    const client = await connect({ GENOME_NEXUS_BASE_URL_GRCH37: 'https://gn.example.org/api', GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream);
    expect(client.getInstructions()).toMatch(
      /^genome-nexus-mcp annotates human variants with the Genome Nexus API, on GRCh37 \(gn\.example\.org\)\. GRCh38 is turned off on this server\.\n/,
    );
    expect(client.getInstructions()).not.toContain('genomenexus.org');
    expect(client.getInstructions()).toContain('the server cannot check the other build, which is turned off here');
    expect(serverInstructions(loadConfig({}))).toContain(
      'annotate_variant checks the other build once and says whether the variant matches there (rows of annotate_variants_batch get no such check)',
    );
  });

  it('gives the location as chromosome:start ref>alt in the summary when upstream gives no HGVS-g', async () => {
    const fetch: FetchLike = (url) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            new URL(url).pathname === '/version'
              ? {}
              : { successfully_annotated: true, annotation_summary: { genomicLocation: { chromosome: '7', start: 140453136, end: 140453136, referenceAllele: 'A', variantAllele: 'T' } } },
          ),
          { status: 200 },
        ),
      );
    const r = await call({ variant: '7,140453136,140453136,A,T', genome_build: 'GRCh37' }, {}, fetch);
    expect(texts(r)[0]).toMatch(/^7:140453136 A>T on GRCh37: /);
  });

  it('gives the build with an unexpected error in a call (B4, X5)', async () => {
    const config = loadConfig({});
    const broken = {
      request: () => Promise.reject(new TypeError('7:g.140453136A>T broke')),
      version: () => Promise.resolve({}),
    } as unknown as GenomeNexusClient;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(config, broken).connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    const original = console.error;
    console.error = () => undefined;
    try {
      const r = (await client.callTool({ name: 'annotate_variant', arguments: { variant: '7:g.140453136A>T', genome_build: 'GRCh38' } })) as CallToolResult;
      expect(texts(r)).toEqual([
        'UPSTREAM_ERROR: The server failed unexpectedly. Try again; if it fails again, the server has a bug.\nBuild: GRCh38 (as given).',
      ]);
    } finally {
      console.error = original;
    }
  });

  it('gives the defaulted build with an unexpected error, once a build was chosen (B3, B4, X5)', async () => {
    const config = loadConfig({});
    // version throws rather than rejects, so the batch fails as a whole and not row by row.
    const broken = {
      request: () => Promise.reject(new TypeError('BRAF V600E broke')),
      version: () => {
        throw new TypeError('broke');
      },
    } as unknown as GenomeNexusClient;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(config, broken).connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    const original = console.error;
    console.error = () => undefined;
    const unexpected = 'UPSTREAM_ERROR: The server failed unexpectedly. Try again; if it fails again, the server has a bug.';
    try {
      const calls: [string, Record<string, unknown>, string][] = [
        ['annotate_variant', { variant: 'BRAF V600E' }, `${unexpected}\nBuild: GRCh37 (the configured default).`],
        ['annotate_variants_batch', { variants: ['BRAF V600E'] }, `${unexpected}\nBuild: GRCh37 (the configured default).`],
        // Coordinate input needs a build, so none was chosen and none is named.
        ['annotate_variant', { variant: '7:g.140453136A>T' }, expect.stringMatching(/^INVALID_INPUT: genome_build is required/) as unknown as string],
      ];
      for (const [name, args, expected] of calls) {
        const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
        expect([name, args, texts(r)]).toEqual([name, args, [expected]]);
      }
    } finally {
      console.error = original;
    }
  });

  it('gives the GRCh38 data note on GRCh38 (B8, q02)', async () => {
    const r = await call({ variant: '7:g.140753336A>T', genome_build: 'GRCh38' });
    const s = r.structuredContent as unknown as Annotation;
    expect(s.provenance.data_notes.join(' ')).toContain('GRCh38 results come from older');
    expect(texts(r)[0]).toMatch(/^7:g\.140753336A>T on GRCh38: BRAF p\.V600E/);
  });

  it('puts every warning in the summary (E3)', async () => {
    const r = await call({ variant: '13:g.55000000G>A', genome_build: 'GRCh37' });
    const s = r.structuredContent as unknown as Annotation;
    expect(s.warnings.length).toBeGreaterThan(0);
    for (const w of s.warnings) expect(texts(r)[0]).toContain(`Warning: ${w}`);
  });

  it('says Mutation Assessor is unavailable in the summary when upstream sent no block for a missense change (A4, E3)', async () => {
    const r = await call({ variant: '7:g.140753336A>T', genome_build: 'GRCh38', include: ['ptms', 'mutation_assessor'] });
    expect(texts(r)[0]).toContain('\nMutation Assessor: unavailable for this call.');
  });

  it('says "The variant" in the summary when upstream gives no location', async () => {
    const fetch: FetchLike = (url) =>
      Promise.resolve(
        new Response(JSON.stringify(new URL(url).pathname === '/version' ? {} : { successfully_annotated: true, annotation_summary: {} }), { status: 200 }),
      );
    const r = await call({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' }, {}, fetch);
    expect(texts(r)[0]).toMatch(/^The variant on GRCh37: no protein change, consequence unknown, on no transcript\.\n/);
  });

  it('returns REF_MISMATCH with the build and the diagnosis (E4, B4, B6, q10)', async () => {
    const r = await call({ variant: '7:g.140753336A>T', genome_build: 'GRCh37' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    const [text] = texts(r);
    expect(text).toMatch(/^REF_MISMATCH: /);
    expect(text).toContain('It matches GRCh38');
    expect(text).toContain('\nBuild: GRCh37 (as given).');
    expect(text).toMatch(/\nUpstream message, quoted as data: ".*does not match/);
  });

  it('returns INVALID_INPUT without calling upstream when the build is missing (B2, E4)', async () => {
    const r = await call({ variant: '7:g.140453136A>T' }, {}, noUpstream);
    expect(r.isError).toBe(true);
    expect(texts(r)[0]).toMatch(/^INVALID_INPUT: genome_build is required/);
  });

  it.each([
    [{ variant: '7:g.140453136A>T', genome_build: 'hg19' }, 'INVALID_INPUT: genome_build must be "GRCh37" or "GRCh38".'],
    [{ variant: '7:g.140453136A>T', genome_build: 'GRCh37', isoform_source: 'ensembl' }, 'INVALID_INPUT: isoform_source must be "mskcc" or "uniprot".'],
    [{ variant: '7:g.140453136A>T', genome_build: 'GRCh37', transcripts: 'some' }, 'INVALID_INPUT: transcripts must be "selected" or "all".'],
    [{ variant: 7 }, 'INVALID_INPUT: variant must be a string, e.g. "7:g.140453136A>T".'],
    [{}, 'INVALID_INPUT: variant must be a string, e.g. "7:g.140453136A>T".'],
    [
      { variant: '7:g.140453136A>T', genome_build: 'GRCh37', fields: ['clinvar'] },
      'INVALID_INPUT: unknown argument "fields"; this version takes variant, genome_build, isoform_source, transcripts and include.',
    ],
    [{ variant: '7:g.140453136A>T', genome_build: 'GRCh37', include: ['oncokb'] }, 'INVALID_INPUT: include takes "clinvar", "hotspots", "population_frequency", "ptms", "mutation_assessor".'],
    [{ variant: '7:g.140453136A>T', genome_build: 'GRCh37', include: 'clinvar' }, 'INVALID_INPUT: include must be a list, e.g. ["clinvar"].'],
    [
      { variant: 7, genome_build: 'hg19' },
      'INVALID_INPUT: variant must be a string, e.g. "7:g.140453136A>T". genome_build must be "GRCh37" or "GRCh38".',
    ],
  ])('rejects invalid arguments with INVALID_INPUT, without calling upstream (X1, E4): %j', async (args, message) => {
    const r = await call(args, {}, noUpstream);
    expect(r.isError).toBe(true);
    expect(texts(r)).toEqual([message]);
  });

  it('reports an upstream status and Retry-After (E4, E5a)', async () => {
    const fetch: FetchLike = () => Promise.resolve(new Response('', { status: 429, headers: { 'Retry-After': '30' } }));
    const [text] = texts(await call({ variant: '7:g.140453136A>T', genome_build: 'GRCh37' }, {}, fetch));
    expect(text).toMatch(/^RATE_LIMITED: /);
    expect(text).toContain('\nUpstream HTTP status: 429.');
    expect(text).toContain('\nRetry after: 30 seconds.');
  });

  it('returns BUILD_UNAVAILABLE for a disabled build, saying the build (B9, B4)', async () => {
    const r = await call({ variant: '7:g.140453136A>T', genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream);
    expect(texts(r)[0]).toMatch(/^BUILD_UNAVAILABLE: [^]*\nBuild: GRCh38 \(as given\)\.$/);
  });
});

describe('failure', () => {
  it('quotes upstream text as JSON, after the server message (X4)', () => {
    const r = failure(new GnError('UPSTREAM_ERROR', 'Upstream could not annotate it.', { upstreamText: 'say "hi"\nnow', build: 'GRCh38', buildDefaulted: true }));
    expect(texts(r)[0]).toBe(
      'UPSTREAM_ERROR: Upstream could not annotate it.\nBuild: GRCh38 (the configured default).\nUpstream message, quoted as data: "say \\"hi\\" now"',
    );
  });

  it('hides an unexpected error behind UPSTREAM_ERROR and logs only its type (X5)', () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(...args);
    try {
      const r = failure(new TypeError('7:g.140453136A>T broke'));
      expect(r.isError).toBe(true);
      expect(texts(r)[0]).toMatch(/^UPSTREAM_ERROR: The server failed unexpectedly/);
      expect(texts(r)[0]).not.toContain('7:g.');
    } finally {
      console.error = original;
    }
    expect(logged).toEqual(['genome-nexus-mcp: unexpected TypeError in a tool call']);
  });

  it('gives the chosen build with an unexpected error (B4)', () => {
    const original = console.error;
    console.error = () => undefined;
    try {
      const r = failure(new Error('x'), { build: 'GRCh37', buildDefaulted: true });
      expect(texts(r)[0]).toBe(
        'UPSTREAM_ERROR: The server failed unexpectedly. Try again; if it fails again, the server has a bug.\nBuild: GRCh37 (the configured default).',
      );
    } finally {
      console.error = original;
    }
  });
});

describe('start', () => {
  it('refuses to start on an invalid configuration value, naming it (C1)', async () => {
    const logged: string[] = [];
    const code = await start({ GENOME_NEXUS_DEFAULT_BUILD: 'hg19' }, () => {
      throw new Error('must not open a transport');
    }, (line) => logged.push(line));
    expect(code).toBe(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^genome-nexus-mcp: not started\. Invalid GENOME_NEXUS_DEFAULT_BUILD: expected/);
  });

  it('serves over the given transport with a valid configuration', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    expect(await start({}, () => serverSide, () => expect.fail('nothing to log'))).toBe(0);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    expect(client.getServerVersion()?.name).toBe('genome-nexus-mcp');
  });
});

describe('output schema', () => {
  // Compile-time: whatever the schema accepts is an Annotation.
  const asAnnotation = (o: z.infer<typeof annotateVariantOutput>): Annotation => o;

  it.each<AnnotateArgs>([
    { variant: '7:g.140453136A>T', genome_build: 'GRCh37', transcripts: 'all' },
    { variant: '7:g.140753336A>T', genome_build: 'GRCh38' },
    { variant: '13:g.55000000G>A', genome_build: 'GRCh37' },
  ])('declares every field annotateVariant returns, so parsing drops nothing (X2): %j', async (args) => {
    const config = loadConfig({});
    const client = new GenomeNexusClient(config, { fetch: replayFetch(), retryDelayMs: 0 });
    const a = await annotateVariant(client, config, args, callDeadline(60_000));
    expect(asAnnotation(annotateVariantOutput.parse(a))).toEqual(a);
  });
});

describe('get_server_info tool (A19)', () => {
  const call = async (args: Record<string, unknown>, env: Record<string, string> = {}, fetch?: FetchLike) =>
    (await (await connect(env, fetch)).callTool({ name: 'get_server_info', arguments: args })) as CallToolResult;

  it('is read-only and advertises the schema it validates with', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'get_server_info');
    expect(tool?.description).toBe(GET_SERVER_INFO_DESCRIPTION);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(getServerInfoInput, { io: 'input', target: 'draft-7' })));
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({});
    expect(r.isError).toBeUndefined();
    expect(getServerInfoOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text).toMatch(/^GRCh37 \(www\.genomenexus\.org\): reachable; Genome Nexus \d+\.\d+[^;]*; VEP cache 116; data sources: /);
    expect(summary?.text).toContain('\nGRCh38 (grch38.genomenexus.org): reachable;');
    expect(summary?.text).toContain('Note (GRCh38): GRCh38 results come from older');
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('summarizes a turned-off build and an unreachable one', async () => {
    const off = await call({}, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' });
    expect((off.content as { text: string }[])[0]?.text).toContain('\nGRCh38: turned off on this server.');
    const down: FetchLike = (url, init) => (new URL(url).host === 'www.genomenexus.org' ? Promise.resolve(new Response('', { status: 500 })) : replayFetch()(url, init));
    const r = await call({}, {}, down);
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^GRCh37 \(www\.genomenexus\.org\): not reachable \(UPSTREAM_ERROR\)\.\n/);
    expect(text).toContain('Warning: Genome Nexus for GRCh37 (www.genomenexus.org) could not be reached: UPSTREAM_ERROR.');
  });

  it('returns INVALID_INPUT for an unknown argument or build, without calling upstream (X1)', async () => {
    for (const args of [{ build: 'GRCh37' }, { genome_build: 'hg19' }]) {
      const r = await call(args, {}, noUpstream);
      expect(r.isError).toBe(true);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names the build in an error for a named build (B4, B9)', async () => {
    const r = await call({ genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream);
    expect(r.isError).toBe(true);
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^BUILD_UNAVAILABLE: /);
    expect(text).toContain('Build: GRCh38 (as given).');
  });
});

describe('get_cancer_hotspots tool (A18)', () => {
  const call = async (args: Record<string, unknown>, fetch?: FetchLike) =>
    (await (await connect({}, fetch)).callTool({ name: 'get_cancer_hotspots', arguments: args })) as CallToolResult;

  it('is read-only and advertises the schema it validates with', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'get_cancer_hotspots');
    expect(tool?.description).toBe(GET_CANCER_HOTSPOTS_DESCRIPTION);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(getCancerHotspotsInput, { io: 'input', target: 'draft-7' })));
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({ gene: 'BRAF', genome_build: 'GRCh37' });
    expect(r.isError).toBeUndefined();
    expect(getCancerHotspotsOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text).toMatch(/^BRAF on GRCh37: \d+ cancer hotspots \(mskcc transcript ENST00000288602\): /);
    expect(summary?.text).toContain('V600 (single residue, ');
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('returns INVALID_INPUT for a gene that is not a symbol, a bad build or isoform source, or an unknown argument, without calling upstream (X1)', async () => {
    for (const args of [{ gene: 'BRAF V600E' }, { gene: '' }, { gene: 'ENST00000288602' }, { gene: 'BRAF', variant: 'x' }, {}, { gene: 'BRAF', genome_build: 'hg19' }, { gene: 'BRAF', isoform_source: 'ensembl' }]) {
      const r = await call(args, noUpstream);
      expect(r.isError).toBe(true);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names the default build in an error (B3, B4)', async () => {
    const r = await call({ gene: 'NOTAGENE1' });
    expect(r.isError).toBe(true);
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^NOT_FOUND: Genome Nexus on GRCh37 has no transcript for gene symbol NOTAGENE1: /);
    expect(text).toContain('Build: GRCh37 (the configured default).');
  });
});

describe('lookup_gene tool (A16)', () => {
  const call = async (args: Record<string, unknown>, fetch?: FetchLike) =>
    (await (await connect({}, fetch)).callTool({ name: 'lookup_gene', arguments: args })) as CallToolResult;

  it('is read-only and advertises the schema it validates with', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'lookup_gene');
    expect(tool?.description).toBe(LOOKUP_GENE_DESCRIPTION);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(lookupGeneInput, { io: 'input', target: 'draft-7' })));
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({ gene: 'BRAF', genome_build: 'GRCh38' });
    expect(r.isError).toBeUndefined();
    expect(lookupGeneOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text).toBe(
      'BRAF on GRCh38 (Entrez 673, ENSG00000157764): mskcc transcript ENST00000646891, protein ENSP00000493543 (766 aa), RefSeq NM_004333.\n' +
        "Warning: The reference transcript ENST00000288602 (uniprot, upstream's default) differs from the mskcc transcript ENST00000646891: protein positions on it may be numbered differently. Its protein is 806 residues long, against 766.",
    );
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('returns INVALID_INPUT for a gene that is neither a symbol nor an Entrez ID, a bad build or isoform source, or an unknown argument, without calling upstream (X1)', async () => {
    for (const args of [{ gene: 'BRAF V600E' }, { gene: '' }, { gene: 'ENST00000288602' }, { gene: '12345678901' }, { gene: '-1' }, { gene: 'BRAF', variant: 'x' }, {}, { gene: 'BRAF', genome_build: 'hg19' }, { gene: 'BRAF', isoform_source: 'ensembl' }]) {
      const r = await call(args, noUpstream);
      expect([args, r.isError]).toEqual([args, true]);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names the default build in an error (B3, B4)', async () => {
    const r = await call({ gene: 'NOTAGENE1' });
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^NOT_FOUND: Gene symbol NOTAGENE1 is not known to Genome Nexus on GRCh37\./);
    expect(text).toContain('Build: GRCh37 (the configured default).');
  });
});

describe('get_protein_domains tool (A17)', () => {
  const call = async (args: Record<string, unknown>, fetch?: FetchLike) =>
    (await (await connect({}, fetch)).callTool({ name: 'get_protein_domains', arguments: args })) as CallToolResult;

  it('is read-only and advertises the schema it validates with', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'get_protein_domains');
    expect(tool?.description).toBe(GET_PROTEIN_DOMAINS_DESCRIPTION);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(getProteinDomainsInput, { io: 'input', target: 'draft-7' })));
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({ gene: 'BRAF', genome_build: 'GRCh37' });
    expect(r.isError).toBeUndefined();
    expect(getProteinDomainsOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text).toBe('BRAF mskcc transcript ENST00000288602 (766 aa) on GRCh37: 3 Pfam domains: PF02196 RBD 156-227; PF00130 C1_1 235-280; PF07714 Pkinase_Tyr 458-712.');
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('summarizes a transcript with no domains with its note', async () => {
    const r = await call({ transcript_id: 'ENST00000534336', genome_build: 'GRCh37' });
    expect((r.content as { text: string }[])[0]?.text).toBe('MALAT1 transcript ENST00000534336 on GRCh37: ENST00000534336 codes for no protein, so it has no Pfam domains.');
  });

  it('returns INVALID_INPUT for both or neither of gene and transcript_id, a bad ID, build or isoform source, isoform_source with transcript_id, or an unknown argument, without calling upstream (X1)', async () => {
    for (const args of [
      {},
      { gene: 'BRAF', transcript_id: 'ENST00000288602' },
      { gene: 'ENST00000288602' },
      { gene: '673' },
      { transcript_id: 'BRAF' },
      { transcript_id: 'ENST00000288602:c.1799T>A' },
      { transcript_id: 'NM_004333' },
      { transcript_id: 'ENST00000288602', isoform_source: 'uniprot' },
      { gene: 'BRAF', genome_build: 'hg19' },
      { gene: 'BRAF', isoform_source: 'ensembl' },
      { gene: 'BRAF', domain: 'PF07714' },
    ]) {
      const r = await call(args, noUpstream);
      expect([args, r.isError]).toEqual([args, true]);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names the default build in an error (B3, B4)', async () => {
    const r = await call({ transcript_id: 'ENST00000000001' });
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^NOT_FOUND: Transcript ENST00000000001 is not known to Genome Nexus on GRCh37\./);
    expect(text).toContain('Build: GRCh37 (the configured default).');
  });
});

describe('find_variants tool (A15)', () => {
  const call = async (args: Record<string, unknown>, fetch?: FetchLike) =>
    (await (await connect({}, fetch)).callTool({ name: 'find_variants', arguments: args })) as CallToolResult;

  it('is read-only and advertises the schema it validates with', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'find_variants');
    expect(tool?.description).toBe(FIND_VARIANTS_DESCRIPTION);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(findVariantsInput, { io: 'input', target: 'draft-7' })));
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({ query: 'KRAS Q61H', genome_build: 'GRCh37' });
    expect(r.isError).toBeUndefined();
    expect(findVariantsOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text).toBe(
      'KRAS Q61H on GRCh37 (mskcc transcript ENST00000311936): 2 genomic variants: 12:g.25380275T>A; 12:g.25380275T>G.\n' +
        "Warning: Upstream couldn't resolve KRAS p.Q61H on ENST00000311936 directly, so Genome Nexus search was used.",
    );
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('summarizes a change other than an SNV by its location and alleles (I5a)', async () => {
    const r = await call({ query: 'EGFR c.2235_2249del', genome_build: 'GRCh37' });
    expect((r.content as { text: string }[])[0]?.text.split('\n')[0]).toBe(
      'EGFR c.2235_2249del on GRCh37 (mskcc transcript ENST00000275493): 1 genomic variant: 7:55242465-55242479 (no genomic HGVS; ref GGAATTAAGAGAAGC, alt -).',
    );
  });

  it('summarizes an empty result with its note', async () => {
    const r = await call({ query: 'BRAF V9999E', genome_build: 'GRCh37' });
    expect((r.content as { text: string }[])[0]?.text).toMatch(/^BRAF V9999E on GRCh37: No genomic variant was found that causes p\.V9999E/);
  });

  it('returns INVALID_INPUT for a query that is not a gene and change, a bad build or isoform source, or an unknown argument, without calling upstream (X1)', async () => {
    for (const args of [{}, { query: 7 }, { query: '7:g.140453136A>T' }, { query: 'BRAF' }, { query: 'BRAF V600E', genome_build: 'hg19' }, { query: 'BRAF V600E', isoform_source: 'ensembl' }, { query: 'BRAF V600E', include: ['clinvar'] }]) {
      const r = await call(args, noUpstream);
      expect([args, r.isError]).toEqual([args, true]);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names the default build in an error (B3, B4)', async () => {
    const r = await call({ query: 'NOTAGENE1 V600E' });
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^NOT_FOUND: Genome Nexus on GRCh37 has no transcript for gene symbol NOTAGENE1: /);
    expect(text).toContain('Build: GRCh37 (the configured default).');
  });
});

describe('annotate_variants_batch tool (A10–A14)', () => {
  const call = async (args: Record<string, unknown>, env: Record<string, string> = {}, fetch?: FetchLike) =>
    (await (await connect(env, fetch)).callTool({ name: 'annotate_variants_batch', arguments: args })) as CallToolResult;

  it('is read-only, sends whole files to the annotation pipeline, and advertises the schema it validates with (A14)', async () => {
    const { tools } = await (await connect({}, noUpstream)).listTools();
    const tool = tools.find((t) => t.name === 'annotate_variants_batch');
    expect(tool?.description).toBe(ANNOTATE_VARIANTS_BATCH_DESCRIPTION);
    expect(tool?.description).toContain('Whole files (MAF, VCF) belong in the Genome Nexus annotation pipeline');
    // B7: it takes coordinates; and research use, as annotate_variant states it (E8).
    expect(tool?.description).toContain('a wrong build can annotate silently when the reference base happens to match');
    expect(tool?.description).toContain('For research use only; not a diagnostic device.');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    const withoutDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));
    expect(withoutDialect(tool?.inputSchema ?? {})).toEqual(withoutDialect(z.toJSONSchema(annotateVariantsBatchInput, { io: 'input', target: 'draft-7' })));
    expect(tool?.inputSchema.required).toEqual(['variants']);
  });

  it('returns structured content that fits its output schema, a summary and the same JSON', async () => {
    const r = await call({ variants: ['7:g.140753336A>T', 'BRAF V600E'], genome_build: 'GRCh38' });
    expect(r.isError).toBeUndefined();
    expect(annotateVariantsBatchOutput.parse(r.structuredContent)).toEqual(r.structuredContent);
    const [summary, copy] = r.content as { text: string }[];
    expect(summary?.text.split('\n')[0]).toBe('2 variants on GRCh38 (mskcc isoforms): 2 annotated, 0 needs_disambiguation, 0 error.');
    expect(JSON.parse(copy?.text ?? '')).toEqual(r.structuredContent);
  });

  it('summarizes an error row with its code', async () => {
    const r = await call({ variants: ['not a variant'], genome_build: 'GRCh37' }, {}, (url) =>
      new URL(url).pathname === '/version' ? Promise.resolve(new Response('{}', { status: 200 })) : Promise.reject(new Error('called upstream')),
    );
    expect((r.content as { text: string }[])[0]?.text.split('\n')[1]).toMatch(/^0\. not a variant: INVALID_INPUT: /);
  });

  it('returns INVALID_INPUT for a list that is missing, empty, too long or not of strings, a bad build, or an unknown argument, without calling upstream (A10, X1)', async () => {
    for (const args of [{}, { variants: [] }, { variants: '7:g.140453136A>T' }, { variants: [7] }, { variants: ['a', 'b', 'c'] }, { variants: ['BRAF V600E'], genome_build: 'hg19' }, { variants: ['BRAF V600E'], variant: 'x' }]) {
      const r = await call(args, { GENOME_NEXUS_BATCH_MAX: '2' }, noUpstream);
      expect([args, r.isError]).toEqual([args, true]);
      expect((r.content as { text: string }[])[0]?.text).toMatch(/^INVALID_INPUT: /);
    }
  });

  it('names a turned-off build in an error (B4, B9)', async () => {
    const r = await call({ variants: ['BRAF V600E'], genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream);
    const text = (r.content as { text: string }[])[0]?.text ?? '';
    expect(text).toMatch(/^BUILD_UNAVAILABLE: GRCh38 is turned off on this server\./);
    expect(text).toContain('Build: GRCh38 (as given).');
  });
});

describe('cancellation (A13, E5b)', () => {
  /** A fetch that never answers: it records each request's signal and rejects only once that signal aborts. */
  function hangingFetch() {
    const signals: AbortSignal[] = [];
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal as AbortSignal;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    return { fetch, signals };
  }

  // Each tool hands the client's cancellation to its upstream requests: through deadlineFor (E5b),
  // or straight to the batch's own budget (A13). Long timeouts, so only the cancellation can abort.
  const env = { GENOME_NEXUS_TIMEOUT_MS: '600000', GENOME_NEXUS_CALL_TIMEOUT_MS: '600000', GENOME_NEXUS_BATCH_TIMEOUT_MS: '600000' };
  // Every tool, since each handler passes the signal on itself.
  const CANCELLED = [
    ['annotate_variant', { variant: '7:g.140453136A>T', genome_build: 'GRCh37' }],
    ['annotate_variants_batch', { variants: ['7:g.140453136A>T'], genome_build: 'GRCh37' }],
    ['find_variants', { query: 'BRAF V600E', genome_build: 'GRCh37' }],
    ['get_cancer_hotspots', { gene: 'BRAF', genome_build: 'GRCh37' }],
    ['lookup_gene', { gene: 'BRAF', genome_build: 'GRCh37' }],
    ['get_protein_domains', { gene: 'BRAF', genome_build: 'GRCh37' }],
    ['get_server_info', {}],
  ] as const;
  it('covers every tool', async () => {
    const listed = (await (await connect()).listTools()).tools.map((t) => t.name);
    expect(CANCELLED.map(([name]) => name).sort()).toEqual(listed.sort());
  });
  for (const [name, args] of CANCELLED) {
    it(`aborts ${name}'s upstream request when the client cancels the call`, async () => {
      const { fetch, signals } = hangingFetch();
      const client = await connect(env, fetch);
      const cancel = new AbortController();
      const pending = client.callTool({ name, arguments: args }, undefined, { signal: cancel.signal });
      await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
      expect(signals.some((s) => s.aborted)).toBe(false);
      cancel.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(signals.every((s) => s.aborted)).toBe(true));
    });
  }
});
