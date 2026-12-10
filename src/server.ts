// The MCP server: server instructions (E3, E8, B7) and the annotate_variant tool (spec §5),
// with failures returned as `isError` results carrying an E4 code.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { annotateVariant, type Annotation } from './annotate.js';
import { callDeadline, type Deadline, type GenomeNexusClient } from './client.js';
import type { Config } from './config.js';
import { GnError } from './errors.js';
import { SERVER_NAME, SERVER_VERSION } from './meta.js';
import { annotateVariantInput, annotateVariantOutput } from './schemas.js';

export const RESEARCH_USE = 'For research use only; not a diagnostic device. Do not use its output for clinical decisions.';

export const WRONG_BUILD =
  'Coordinates mean different variants on GRCh37 and GRCh38, and a wrong build can annotate silently when the reference base happens to match, so confirm the build with the user when the variant\'s source does not state it.';

export const SERVER_INSTRUCTIONS = [
  'genome-nexus-mcp annotates human variants with the Genome Nexus API, on GRCh37 (www.genomenexus.org) and GRCh38 (grch38.genomenexus.org).',
  RESEARCH_USE,
  `Pass genome_build for genomic coordinates. ${WRONG_BUILD} On a reference-allele mismatch the server checks the other build once and says whether the variant matches there; it never switches builds by itself.`,
  'Protein numbering depends on the isoform source (mskcc by default, or uniprot): the same variant can be BRAF V600E on one transcript and V640E on another. Report the transcript with the protein change.',
  'Every result has warnings[] and provenance (build, whether it was defaulted, transcript, isoform source, data notes). Pass the warnings on to the user. GRCh38 results come from older server software and live Ensembl VEP, so they can change.',
].join('\n\n');

export const ANNOTATE_VARIANT_DESCRIPTION = [
  'Annotate one human variant: gene, transcript and RefSeq ID, HGVS c. and p., consequence, variant classification, exon, SIFT, PolyPhen and AlphaMissense, with provenance and warnings.',
  RESEARCH_USE,
  `This version accepts genomic HGVS and chromosome,start,end,ref,alt input, and needs genome_build for them. ${WRONG_BUILD}`,
  'A REF_MISMATCH error says whether the reference allele matches on the other build; call again with that genome_build only if the variant\'s source supports it.',
  'Read warnings[] before interpreting the result.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: true } as const;

export function createServer(config: Config, client: GenomeNexusClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: SERVER_INSTRUCTIONS });
  server.registerTool(
    'annotate_variant',
    {
      title: 'Annotate a variant',
      description: ANNOTATE_VARIANT_DESCRIPTION,
      inputSchema: annotateVariantInput,
      outputSchema: annotateVariantOutput,
      annotations: READ_ONLY,
    },
    (args, extra) =>
      run(async () => {
        const result = await annotateVariant(client, config, args, deadlineFor(config, extra.signal));
        return success(summarize(result), annotateVariantOutput.parse(result));
      }),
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

async function run(call: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await call();
  } catch (err) {
    return failure(err);
  }
}

/** E4: `isError` with one code and the server's message first; upstream text only as quoted data (X4). */
export function failure(err: unknown): CallToolResult {
  if (!(err instanceof GnError)) {
    // Log the error's type only: its message could hold the variant (X5).
    console.error(`${SERVER_NAME}: unexpected ${err instanceof Error ? err.name : typeof err} in a tool call`);
    return errorResult('UPSTREAM_ERROR: The server failed unexpectedly. Try again; if it fails again, the server has a bug.');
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
  const where = a.variant.hgvsg ?? [a.variant.chromosome, a.variant.start, a.variant.ref, a.variant.alt].join(':');
  const change = a.transcript.protein_change ?? a.transcript.hgvsc ?? 'no protein change';
  const gene = a.gene.symbol === null ? '' : `${a.gene.symbol} `;
  const transcript = a.transcript.transcript_id === null ? 'no transcript' : `${a.transcript.transcript_id} (${a.provenance.isoform_source})`;
  const build = `${a.provenance.build}${a.provenance.build_defaulted ? ', the configured default' : ''}`;
  const lines = [`${where} on ${build}: ${gene}${change}, ${a.transcript.consequence ?? 'consequence unknown'}, on ${transcript}.`];
  for (const warning of a.warnings) lines.push(`Warning: ${warning}`);
  return lines.join('\n');
}
