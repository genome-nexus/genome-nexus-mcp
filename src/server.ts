// The MCP server: server instructions (E3, E8, B7) and the tools (spec §5),
// with failures returned as `isError` results carrying an E4 code.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { annotateVariant, type Annotation } from './annotate.js';
import { callDeadline, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, Config } from './config.js';
import { GnError } from './errors.js';
import { SERVER_NAME, SERVER_VERSION } from './meta.js';
import {
  annotateVariantAdvertisedInput,
  annotateVariantInput,
  annotateVariantOutput,
  getCancerHotspotsAdvertisedInput,
  getCancerHotspotsInput,
  getCancerHotspotsOutput,
  getServerInfoAdvertisedInput,
  lookupGeneAdvertisedInput,
  lookupGeneInput,
  lookupGeneOutput,
  getServerInfoInput,
  getServerInfoOutput,
} from './schemas.js';
import { serverInfo, type ServerInfo } from './serverinfo.js';
import { geneHotspots, type GeneHotspotsResult } from './genehotspots.js';
import { lookupGene, type LookupGeneResult } from './genelookup.js';
import { proteinDomains, type ProteinDomainsResult } from './domains.js';
import { getProteinDomainsAdvertisedInput, getProteinDomainsInput, getProteinDomainsOutput } from './domainschemas.js';
import { findVariants, type FindVariantsResult } from './findvariants.js';
import { findVariantsAdvertisedInput, findVariantsInput, findVariantsOutput } from './variantschemas.js';
import { changeLabel } from './rsid.js';
import { annotateBatch, summarizeBatch } from './batch.js';
import { ANNOTATE_VARIANTS_BATCH_DESCRIPTION, annotateVariantsBatchAdvertisedInput, annotateVariantsBatchInput, annotateVariantsBatchOutput } from './batchschemas.js';

export const RESEARCH_USE = 'For research use only; not a diagnostic device. Do not use its output for clinical decisions.';

export const WRONG_BUILD =
  'Coordinates mean different variants on GRCh37 and GRCh38, and a wrong build can annotate silently when the reference base happens to match, so confirm the build with the user when the variant\'s source does not state it.';

/** Server instructions, naming the hosts this configuration uses and any build it turns off (B9). */
export function serverInstructions(config: Config): string {
  const served = (build: Build) => {
    const url = config.baseUrls[build];
    return url === null ? null : `${build} (${new URL(url).host})`;
  };
  const builds = [served('GRCh37'), served('GRCh38')].filter((b) => b !== null);
  const off = (['GRCh37', 'GRCh38'] as const).filter((b) => config.baseUrls[b] === null);
  return [
    `genome-nexus-mcp annotates human variants with the Genome Nexus API, on ${builds.length > 0 ? builds.join(' and ') : 'no build'}.${
      off.length > 0 ? ` ${off.join(' and ')} ${off.length > 1 ? 'are' : 'is'} turned off on this server.` : ''
    }`,
    RESEARCH_USE,
    `Pass genome_build for genomic coordinates. ${WRONG_BUILD} ${
      off.length === 0
        ? 'On a reference-allele mismatch for genomic coordinates the server checks the other build once and says whether the variant matches there; it never switches builds by itself.'
        : 'On a reference-allele mismatch for genomic coordinates the server cannot check the other build, which is turned off here, and it never switches builds by itself.'
    }`,
    ...GUIDANCE,
  ].join('\n\n');
}

const GUIDANCE = [
  'Protein numbering depends on the isoform source (mskcc by default, or uniprot): the same variant can be BRAF V600E on one transcript and V640E on another. Report the transcript with the protein change.',
  'Every result has warnings[] and provenance (build, whether it was defaulted, transcript, isoform source, data notes). Pass the warnings on to the user. GRCh38 results come from older server software and live Ensembl VEP, so they can change.',
];

export const ANNOTATE_VARIANT_DESCRIPTION = [
  'Annotate one human variant: gene, transcript and RefSeq ID, HGVS c. and p., consequence, variant classification, exon, SIFT, PolyPhen and AlphaMissense, with provenance and warnings.',
  RESEARCH_USE,
  `This version accepts genomic HGVS, chromosome,start,end,ref,alt and dbSNP rsID (rs113488022) input, which need genome_build (${WRONG_BUILD}); a gene with a protein or cDNA change (BRAF V600E, KRAS c.35G>A), which is resolved on the isoform source's transcript; and a change on a transcript (ENST00000288602:c.1799T>A, NM_004333:c.1799T>A, ENSP00000288602:p.Val600Glu). Gene and transcript input use the server's default build unless genome_build is given. An rsID with several alternate alleles returns needs_disambiguation, with one candidate per allele and none annotated; annotate the one you want by its input.`,
  'For coordinate input, a REF_MISMATCH error says whether the reference allele matches on the other build, when that build is turned on; call again with that genome_build only if the variant\'s source supports it.',
  'Extra data comes only when asked for with include: "clinvar" answers "what clinical significance (e.g. pathogenic) has ClinVar recorded for it?" (mostly germline classifications, not somatic oncogenicity), "hotspots" "is it a cancer hotspot?", "population_frequency" "how common is it?", "ptms" "does it hit a modification site?" and "mutation_assessor" "how damaging is the protein change?".',
  'Read warnings[] before interpreting the result.',
].join(' ');

export const GET_SERVER_INFO_DESCRIPTION = [
  'Report, for each genome build, whether this server has it turned off or can reach Genome Nexus for it, the Genome Nexus server version, the VEP versions, every data source upstream lists with its version, and the data notes.',
  'Use it to answer which build has a data source or which version it uses, or to check that a build is up before annotating.',
].join(' ');

export const GET_CANCER_HOTSPOTS_DESCRIPTION = [
  "List a gene's cancer hotspots (Cancer Hotspots and 3D Hotspots): each hotspot residue with its type, tumour count and the transcript it is keyed to, across all of the gene's transcripts.",
  "A hotspot keyed to another transcript than the isoform source's, or any hotspot on GRCh38, may number residues differently; each such hotspot carries a numbering_note. To ask whether one variant is a hotspot, use annotate_variant with include [\"hotspots\"].",
  'Uses the server\'s default build unless genome_build is given.',
].join(' ');

export const LOOKUP_GENE_DESCRIPTION = [
  "Look up a gene by HGNC symbol or Entrez gene ID: its official symbol, Entrez and Ensembl gene IDs, and the isoform source's transcript with its protein ID, RefSeq ID and protein length.",
  "When the other isoform source picks a different transcript (on GRCh38, BRAF's mskcc ENST00000646891 against uniprot's ENST00000288602), it is returned too, since protein positions on it may be numbered differently.",
  'Uses the server\'s default build unless genome_build is given.',
].join(' ');

export const FIND_VARIANTS_DESCRIPTION = [
  'Find the genomic variants that cause a gene\'s protein or cDNA change (BRAF V600E, KRAS c.35G>A) on the isoform source\'s transcript: each one\'s genomic HGVS, verified by annotating it, with its alleles and the transcript used. No annotation is returned; annotate a variant with annotate_variant.',
  'A protein change that several single-nucleotide changes cause (KRAS Q61H) gives every one; when any single-nucleotide change causes it, deletions, insertions and other longer changes are not listed. An empty list, with a note, means none was found.',
  'Uses the server\'s default build unless genome_build is given.',
].join(' ');

export const GET_PROTEIN_DOMAINS_DESCRIPTION = [
  "List the Pfam domains of a gene's isoform-source transcript, or of a named Ensembl transcript: each domain's accession, name and start and end residues.",
  "Residues are in that transcript's own protein numbering, which can differ between transcripts (on GRCh38, ENST00000288602's kinase domain starts 40 residues later than the mskcc transcript's).",
  'Uses the server\'s default build unless genome_build is given.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true } as const;

export function createServer(config: Config, client: GenomeNexusClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: serverInstructions(config) });
  server.registerTool(
    'annotate_variant',
    {
      title: 'Annotate a variant',
      description: ANNOTATE_VARIANT_DESCRIPTION,
      inputSchema: annotateVariantAdvertisedInput,
      outputSchema: annotateVariantOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = annotateVariantInput.safeParse(raw);
      // X1: arguments are checked here, not by the SDK, so the error is the server's own (E4).
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const args = parsed.data;
      // B4 for an unexpected error, which carries no build of its own. This version defaults no build
      // (coordinate input needs one), so a call without genome_build has no build to report.
      const chosen = args.genome_build === undefined ? null : { build: args.genome_build, buildDefaulted: false };
      try {
        const result = await annotateVariant(client, config, args, deadlineFor(config, extra.signal));
        return success(summarize(result), annotateVariantOutput.parse(result));
      } catch (err) {
        return failure(err, chosen);
      }
    },
  );
  server.registerTool(
    'annotate_variants_batch',
    {
      title: 'Annotate a list of variants',
      description: ANNOTATE_VARIANTS_BATCH_DESCRIPTION,
      inputSchema: annotateVariantsBatchAdvertisedInput,
      outputSchema: annotateVariantsBatchOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = annotateVariantsBatchInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const chosen = parsed.data.genome_build === undefined ? null : { build: parsed.data.genome_build, buildDefaulted: false };
      try {
        // A13: the batch's own budget, not E5b's, and ended when the client cancels the call.
        const result = await annotateBatch(client, config, parsed.data, extra.signal);
        return success(summarizeBatch(result), annotateVariantsBatchOutput.parse(result));
      } catch (err) {
        return failure(err, chosen);
      }
    },
  );
  server.registerTool(
    'find_variants',
    {
      title: 'Find the variants that cause a change',
      description: FIND_VARIANTS_DESCRIPTION,
      inputSchema: findVariantsAdvertisedInput,
      outputSchema: findVariantsOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = findVariantsInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const build = parsed.data.genome_build ?? config.defaultBuild;
      try {
        const result = await findVariants(client, config, parsed.data, deadlineFor(config, extra.signal));
        return success(summarizeVariants(result), findVariantsOutput.parse(result));
      } catch (err) {
        return failure(err, { build, buildDefaulted: parsed.data.genome_build === undefined });
      }
    },
  );
  server.registerTool(
    'get_cancer_hotspots',
    {
      title: "A gene's cancer hotspots",
      description: GET_CANCER_HOTSPOTS_DESCRIPTION,
      inputSchema: getCancerHotspotsAdvertisedInput,
      outputSchema: getCancerHotspotsOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = getCancerHotspotsInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const build = parsed.data.genome_build ?? config.defaultBuild;
      try {
        const result = await geneHotspots(client, config, parsed.data, deadlineFor(config, extra.signal));
        return success(summarizeHotspots(result), getCancerHotspotsOutput.parse(result));
      } catch (err) {
        return failure(err, { build, buildDefaulted: parsed.data.genome_build === undefined });
      }
    },
  );
  server.registerTool(
    'lookup_gene',
    {
      title: 'Look up a gene',
      description: LOOKUP_GENE_DESCRIPTION,
      inputSchema: lookupGeneAdvertisedInput,
      outputSchema: lookupGeneOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = lookupGeneInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const build = parsed.data.genome_build ?? config.defaultBuild;
      try {
        const result = await lookupGene(client, config, parsed.data, deadlineFor(config, extra.signal));
        return success(summarizeGene(result), lookupGeneOutput.parse(result));
      } catch (err) {
        return failure(err, { build, buildDefaulted: parsed.data.genome_build === undefined });
      }
    },
  );
  server.registerTool(
    'get_protein_domains',
    {
      title: "A transcript's protein domains",
      description: GET_PROTEIN_DOMAINS_DESCRIPTION,
      inputSchema: getProteinDomainsAdvertisedInput,
      outputSchema: getProteinDomainsOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = getProteinDomainsInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const build = parsed.data.genome_build ?? config.defaultBuild;
      try {
        const result = await proteinDomains(client, config, parsed.data, deadlineFor(config, extra.signal));
        return success(summarizeDomains(result), getProteinDomainsOutput.parse(result));
      } catch (err) {
        return failure(err, { build, buildDefaulted: parsed.data.genome_build === undefined });
      }
    },
  );
  server.registerTool(
    'get_server_info',
    {
      title: 'Genome Nexus server information',
      description: GET_SERVER_INFO_DESCRIPTION,
      inputSchema: getServerInfoAdvertisedInput,
      outputSchema: getServerInfoOutput,
      annotations: READ_ONLY,
    },
    async (raw, extra) => {
      const parsed = getServerInfoInput.safeParse(raw);
      if (!parsed.success) return failure(new GnError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join(' ')));
      const build = parsed.data.genome_build;
      const chosen = build === undefined ? null : { build, buildDefaulted: false };
      try {
        const result = await serverInfo(client, config, parsed.data, deadlineFor(config, extra.signal));
        return success(summarizeInfo(result), getServerInfoOutput.parse(result));
      } catch (err) {
        return failure(err, chosen);
      }
    },
  );
  return server;
}

/** E5b's per-call deadline, also ended when the client cancels the call. */
function deadlineFor(config: Config, cancelled: AbortSignal): Deadline {
  const deadline = callDeadline(config.callTimeoutMs);
  return { signal: AbortSignal.any([deadline.signal, cancelled]), ms: deadline.ms };
}

/**
 * Structured content plus text for clients that only read `content`: a short summary, then the
 * same JSON (the MCP specification's advice for tools with an output schema).
 */
function success(summary: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: JSON.stringify(structured) },
    ],
    structuredContent: structured,
  };
}

/** E4: `isError` with one code and the server's message first; upstream text only as quoted data (X4). */
export function failure(err: unknown, chosen: { build: Build; buildDefaulted: boolean } | null = null): CallToolResult {
  if (!(err instanceof GnError)) {
    // Log the error's type only: its message could hold the variant (X5).
    console.error(`${SERVER_NAME}: unexpected ${err instanceof Error ? err.name : typeof err} in a tool call`);
    return failure(
      new GnError('UPSTREAM_ERROR', 'The server failed unexpectedly. Try again; if it fails again, the server has a bug.', chosen ?? {}),
    );
  }
  const { build, buildDefaulted, status, retryAfterSeconds, upstreamText } = err.details;
  const lines = [`${err.code}: ${err.message}`];
  if (build !== undefined) lines.push(`Build: ${build} (${buildDefaulted === true ? 'the configured default' : 'as given'}).`);
  if (status !== undefined) lines.push(`Upstream HTTP status: ${status}.`);
  if (retryAfterSeconds !== undefined) lines.push(`Retry after: ${retryAfterSeconds} seconds.`);
  if (upstreamText !== undefined) lines.push(`Upstream message, quoted as data: ${JSON.stringify(upstreamText)}`);
  return errorResult(lines.join('\n'));
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function summarize(a: Annotation): string {
  const { chromosome, start, end, ref, alt } = a.variant;
  // Without HGVS-g, the location in §4's chromosome:start ref>alt form, or only the position (I5a).
  const span = chromosome !== null && start !== null ? `${chromosome}:${start}${end !== null && end !== start ? `-${end}` : ''}` : null;
  const located = span !== null && ref !== null && alt !== null ? `${span} ${ref}>${alt}` : span;
  const where = a.variant.hgvsg ?? located ?? 'The variant';
  const change = a.transcript.protein_change ?? a.transcript.hgvsc ?? 'no protein change';
  const gene = a.gene.symbol === null ? '' : `${a.gene.symbol} `;
  const transcript = a.transcript.transcript_id === null ? 'no transcript' : `${a.transcript.transcript_id} (${a.provenance.isoform_source})`;
  const build = `${a.provenance.build}${a.provenance.build_defaulted ? ', the configured default' : ''}`;
  const candidates = a.candidates ?? [];
  // I4's candidates have an HGVS-g; an rsID's alleles (I6) have only their input.
  const listed = candidates.map((c) => c.hgvsg ?? `${c.input} (${changeLabel(c)})`).join(', ');
  const disambiguation = candidates.every((c) => c.hgvsg !== null)
    ? `${gene}${change} on ${transcript} is caused by ${candidates.length} genomic variants: ${listed}.`
    : `${gene}${span ?? 'the site'} has ${candidates.length} alternate alleles, on ${transcript}, listed in the warning below and in candidates.`;
  const lines =
    a.status === 'needs_disambiguation'
      ? [`Needs disambiguation on ${build}: ${disambiguation}`]
      : [`${where} on ${build}: ${gene}${change}, ${a.transcript.consequence ?? 'consequence unknown'}, on ${transcript}.`];
  lines.push(...enrichmentLines(a));
  for (const warning of a.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function summarizeHotspots(r: GeneHotspotsResult): string {
  const build = `${r.provenance.build}${r.provenance.build_defaulted ? ', the configured default' : ''}`;
  const lines = [
    r.hotspots.length === 0
      ? `${r.gene} on ${build}: ${r.note ?? 'no cancer hotspots found.'}`
      : `${r.gene} on ${build}: ${r.hotspots.length} cancer hotspots (${r.provenance.isoform_source} transcript ${r.provenance.transcript_id}): ${r.hotspots
          .map((h) => `${h.residue ?? '?'} (${h.type ?? 'type unknown'}, ${h.tumor_count ?? '?'} tumours, on ${h.transcript_id ?? 'an unnamed transcript'}${h.numbering_note === null ? '' : ', numbering may differ'})`)
          .join('; ')}.`,
  ];
  for (const warning of r.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function summarizeGene(r: LookupGeneResult): string {
  const build = `${r.provenance.build}${r.provenance.build_defaulted ? ', the configured default' : ''}`;
  const t = r.transcript;
  const ids = [r.gene.entrez_gene_id === null ? null : `Entrez ${r.gene.entrez_gene_id}`, r.gene.ensembl_gene_id].filter((v) => v !== null);
  const lines = [
    `${r.gene.symbol} on ${build}${ids.length > 0 ? ` (${ids.join(', ')})` : ''}: ${r.provenance.isoform_source} transcript ${t.transcript_id}` +
      `${t.protein_id === null ? '' : `, protein ${t.protein_id}`}${t.protein_length === null ? '' : ` (${t.protein_length} aa)`}${t.refseq_mrna_id === null ? '' : `, RefSeq ${t.refseq_mrna_id}`}.`,
  ];
  for (const warning of r.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function summarizeVariants(r: FindVariantsResult): string {
  const build = `${r.provenance.build}${r.provenance.build_defaulted ? ', the configured default' : ''}`;
  const on = `${r.provenance.isoform_source} transcript ${r.provenance.transcript_id}`;
  const lines = [
    r.candidates.length === 0
      ? `${r.query} on ${build}: ${r.note ?? 'no genomic variant found.'}`
      : `${r.query} on ${build} (${on}): ${r.candidates.length === 1 ? '1 genomic variant' : `${r.candidates.length} genomic variants`}: ${r.candidates
          .map((c) => c.hgvsg ?? `${c.chromosome ?? '?'}:${c.start ?? '?'}-${c.end ?? '?'} (no genomic HGVS; ref ${c.ref ?? 'not reported'}, alt ${c.alt ?? 'not reported'})`)
          .join('; ')}.`,
  ];
  for (const warning of r.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function summarizeDomains(r: ProteinDomainsResult): string {
  const build = `${r.provenance.build}${r.provenance.build_defaulted ? ', the configured default' : ''}`;
  const transcript = `${r.gene === null ? '' : `${r.gene} `}${r.provenance.isoform_source === null ? '' : `${r.provenance.isoform_source} `}transcript ${r.transcript_id}` +
    `${r.protein_length === null ? '' : ` (${r.protein_length} aa)`}`;
  const lines = [
    r.domains === null
      ? `${transcript} on ${build}: Pfam domains unavailable.`
      : r.domains.length === 0
        ? `${transcript} on ${build}: ${r.note ?? 'no Pfam domains.'}`
        : `${transcript} on ${build}: ${r.domains.length} Pfam domains: ${r.domains.map((d) => `${d.accession}${d.name === null ? '' : ` ${d.name}`} ${d.start ?? '?'}-${d.end ?? '?'}`).join('; ')}.`,
  ];
  for (const warning of r.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function summarizeInfo(info: ServerInfo): string {
  const lines = info.builds.map((b) => {
    if (b.status === 'disabled') return `${b.build}: turned off on this server.`;
    if (b.status === 'unreachable') return `${b.build} (${b.upstream_host ?? 'unknown host'}): not reachable (${b.error?.code ?? 'UPSTREAM_ERROR'}).`;
    const vep = b.vep === null ? [] : [b.vep.server_version === null ? null : `server ${b.vep.server_version}`, b.vep.cache_version === null ? null : `cache ${b.vep.cache_version}`].filter((v) => v !== null);
    const sources = b.data_sources?.map((s) => (s.version === null ? s.source : `${s.source} ${s.version}`)) ?? null;
    return `${b.build} (${b.upstream_host ?? 'unknown host'}): reachable; Genome Nexus ${b.genome_nexus_version ?? 'version unknown'}; VEP ${vep.length > 0 ? vep.join(', ') : 'version not reported'}; data sources: ${sources === null ? 'not reported' : sources.length > 0 ? sources.join('; ') : 'none listed'}.`;
  });
  for (const b of info.builds) for (const note of b.data_notes) lines.push(`Note (${b.build}): ${note}`);
  for (const warning of info.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}

function enrichmentLines(a: Annotation): string[] {
  const lines: string[] = [];
  const clinvar = a.enrichments?.clinvar;
  if (clinvar?.status === 'none_found') lines.push('ClinVar: no record found.');
  if (clinvar?.status === 'unavailable') lines.push('ClinVar: unavailable for this call.');
  if (clinvar?.status === 'found') {
    const conflicts = clinvar.conflicting_classifications === null ? '' : ` (${clinvar.conflicting_classifications})`;
    const id = clinvar.variation_id === null ? '' : `, variation ${clinvar.variation_id}`;
    lines.push(`ClinVar: ${clinvar.clinical_significance ?? 'no clinical significance given'}${conflicts}${id}.`);
  }
  const hotspots = a.enrichments?.hotspots;
  if (hotspots?.status === 'none_found') lines.push('Cancer hotspots: none found.');
  if (hotspots?.status === 'unavailable') lines.push('Cancer hotspots: unavailable for this call.');
  if (hotspots?.status === 'found' || hotspots?.status === 'possible') {
    const hits = hotspots.hits.map((h) => `${h.residue ?? '?'} (${h.type ?? 'type unknown'}, ${h.tumor_count ?? '?'} tumours) on ${h.transcript_id ?? 'an unnamed transcript'}`);
    // A5: say when the cross-check found it, and that a possible hotspot is not confirmed.
    const label = hotspots.status === 'possible' ? 'Possible cancer hotspots (cross-check, not confirmed; see warnings)' : hotspots.found_by === 'cross_check' ? 'Cancer hotspots (found by the cross-check)' : 'Cancer hotspots';
    lines.push(`${label}: ${hits.join('; ')}.`);
  }
  const freq = a.enrichments?.population_frequency;
  if (freq?.status === 'none_found') lines.push('gnomAD: no record found.');
  if (freq?.status === 'unavailable') lines.push('gnomAD: unavailable for this call.');
  if (freq?.status === 'found') {
    const af = (f: typeof freq.gnomad_exome) => (f === null ? 'no record' : `allele frequency ${f.allele_frequency ?? 'unknown'}`);
    lines.push(`gnomAD: exomes ${af(freq.gnomad_exome)}; genomes ${af(freq.gnomad_genome)}.`);
  }
  const ptms = a.enrichments?.ptms;
  if (ptms?.status === 'none_found') lines.push('PTMs at the affected residue: none found.');
  if (ptms?.status === 'unavailable') lines.push('PTMs: unavailable for this call.');
  if (ptms?.status === 'found') lines.push(`PTMs at the affected residue: ${ptms.ptms.map((p) => `${p.type ?? 'unknown'} at ${p.position ?? '?'}`).join('; ')}.`);
  const ma = a.enrichments?.mutation_assessor;
  if (ma?.status === 'none_found') lines.push('Mutation Assessor: no score.');
  if (ma?.status === 'unavailable') lines.push('Mutation Assessor: unavailable for this call.');
  if (ma?.status === 'found') lines.push(`Mutation Assessor: ${ma.impact ?? 'impact unknown'} (score ${ma.score ?? 'unknown'}) for ${ma.protein_change ?? 'its protein change'}.`);
  return lines;
}
