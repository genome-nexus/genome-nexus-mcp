// find_variants (spec A15): the genomic variants that cause a gene's protein or cDNA change, without annotating
// them. Resolution is annotate_variant's (I2, else I3): the change on the selected isoform's transcript, then, for
// a protein substitution that route can't resolve, Genome Nexus search with each candidate checked on that transcript.
import { geneError, synonym, type GeneInput } from './annotate.js';
import { proteinChangeOf } from './numbering.js';
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { upstreamFields, variantSources, type DataSource } from './enrich.js';
import { GnError } from './errors.js';
import { num, record, text } from './fields.js';
import { REF_MISMATCH, TRANSCRIPT_MISMATCH, transcriptVariant } from './genomic.js';
import { parseVariant } from './input.js';
import { GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';
import { geneTranscript, threeLetter } from './resolve.js';
import { searchCandidates, substitution } from './search.js';

export interface FindVariantsArgs {
  readonly query: string;
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
}

export interface VariantCandidate {
  /** null when the change was resolved on the transcript and isn't an SNV, for which no genomic HGVS is built (I5a); search's candidates keep theirs. */
  readonly hgvsg: string | null;
  readonly chromosome: string | null;
  readonly start: number | null;
  readonly end: number | null;
  /** null on GRCh38 when the change was resolved on the transcript and isn't an SNV, whose alleles upstream may give on the transcript strand (I5a). */
  readonly ref: string | null;
  readonly alt: string | null;
  readonly transcript_id: string;
}

export interface FindVariantsResult {
  readonly query: string;
  readonly gene: string;
  readonly candidates: readonly VariantCandidate[];
  /** How the candidates were found: the selected transcript (I2) or Genome Nexus search (I3); null when none was. */
  readonly found_by: 'transcript' | 'search' | null;
  /** E9's note when no candidate was found; else null. */
  readonly note: string | null;
  readonly warnings: readonly string[];
  readonly provenance: {
    readonly build: Build;
    readonly build_defaulted: boolean;
    readonly upstream_host: string;
    readonly genome_nexus_version: string | null;
    readonly transcript_id: string;
    readonly isoform_source: IsoformSource;
    readonly data_notes: readonly string[];
    readonly data_sources: readonly DataSource[];
  };
}

const unversioned = (id: string | null) => id?.replace(/\.[0-9]+$/, '') ?? null;
/** An allele as upstream gives it: bases or `-`, else null. */
const allele = (value: unknown) => (typeof value === 'string' && /^(?:[ACGTN]+|-)$/.test(value) ? value : null);

export async function findVariants(client: GenomeNexusClient, config: Config, args: FindVariantsArgs, deadline: Deadline): Promise<FindVariantsResult> {
  const input = parseQuery(args.query);
  // B3: a gene and change take the configured default build.
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  const isoform = args.isoform_source ?? config.defaultIsoform;
  const versionBody = version(client, build, deadline);
  try {
    const gene = await geneTranscript(client, build, input.gene, isoform, deadline);
    const symbol = gene.symbol ?? input.gene;
    const described = `${input.gene} ${input.change}`;
    if (input.kind === 'gene_protein' && gene.proteinId === null) {
      throw new GnError('NOT_FOUND', `The ${isoform} transcript of ${input.gene} on ${build}, ${gene.transcriptId}, has no protein, so ${input.change} can't be resolved on it. Give the variant by its genomic position to annotate_variant instead (genomic HGVS or chromosome,start,end,ref,alt), with genome_build.`);
    }
    const query = { isoformOverrideSource: isoform, fields: upstreamFields([]) };
    // I2: through the selected isoform's transcript, `ENSP…:p.` with three-letter codes or `ENST…:c.`.
    const on = input.kind === 'gene_protein' ? `${gene.proteinId ?? ''}:${threeLetter(input.change)}` : `${gene.transcriptId}:${input.change}`;
    const body = record(await client.request(build, { path: path`/annotation/${on}`, query }, deadline));
    const warnings = synonym(input, gene);
    let candidates: VariantCandidate[];
    let foundBy: 'transcript' | 'search' | null;
    let note: string | null = null;
    if (body['successfully_annotated'] === true) {
      const selected = record(record(body['annotation_summary'])['transcriptConsequenceSummary']);
      const transcriptId = text(selected['transcriptId']);
      if (unversioned(transcriptId) !== unversioned(gene.transcriptId)) {
        throw new GnError(
          'UPSTREAM_ERROR',
          `Upstream resolved ${described} on ${transcriptId ?? 'no transcript'}, not on ${gene.transcriptId}, the ${isoform} transcript it was asked on, so the result is not reported.`,
        );
      }
      // I5, I5a: an SNV's HGVS-g is built and verified; any other change keeps upstream's location.
      const genomic = await transcriptVariant(client, build, body, [], isoform, described, deadline);
      warnings.push(...genomic.warnings);
      const location = genomic.location;
      candidates = [
        {
          hgvsg: genomic.hgvsg,
          chromosome: text(location['chromosome']),
          start: num(location['start']),
          end: num(location['end']),
          ref: genomic.allelesUnsure ? null : allele(location['referenceAllele']),
          alt: genomic.allelesUnsure ? null : allele(location['variantAllele']),
          transcript_id: gene.transcriptId,
        },
      ];
      foundBy = 'transcript';
    } else {
      const message = text(body['errorMessage']);
      // I3: only a protein substitution the transcript can't resolve, other than by a reference mismatch, goes to search.
      const change = input.kind === 'gene_protein' ? substitution(input.change) : null;
      if (change === null || gene.proteinId === null || (message !== null && TRANSCRIPT_MISMATCH.test(message))) throw geneError(input, gene, build, isoform, message);
      const found = await searchCandidates(client, build, symbol, gene.proteinId, change, deadline);
      const checked = await Promise.all(found.map((hgvsg) => checkCandidate(client, build, hgvsg, gene.transcriptId, change, query, deadline)));
      candidates = checked.filter((c): c is VariantCandidate => typeof c !== 'string');
      const dropped = checked.filter((c): c is string => typeof c === 'string');
      warnings.push(`Upstream couldn't resolve ${described} on ${gene.transcriptId} directly, so Genome Nexus search was used.`);
      warnings.push(...dropped.map((d) => `Search also gave ${d}, so it is left out.`));
      foundBy = 'search';
      if (candidates.length === 0) {
        // E9: a lookup that finds nothing is an empty list with a note.
        note = `No genomic variant was found that causes ${change} on ${symbol}'s ${isoform} transcript ${gene.transcriptId} on ${build}: the transcript couldn't resolve it, and search gave ${found.length === 0 ? 'none' : 'none annotated as it'}. Check the change.`;
        // So that an upstream failure on the transcript route doesn't read as "no such variant" alone.
        if (message !== null) warnings.push(`Genome Nexus's answer for ${on} was: "${message}"`);
        foundBy = null;
      }
    }
    const versions = await versionBody;
    return {
      query: args.query,
      gene: symbol,
      candidates,
      found_by: foundBy,
      note,
      warnings,
      provenance: {
        build,
        build_defaulted: defaulted,
        upstream_host: upstreamHost(config, build),
        genome_nexus_version: versionOf(versions),
        transcript_id: gene.transcriptId,
        isoform_source: isoform,
        data_notes: build === 'GRCh38' ? [GRCH38_NOTE] : [],
        data_sources: variantSources(versions),
      },
    };
  } catch (err) {
    // B4: an error after the build was chosen names it.
    if (err instanceof GnError && err.details.build === undefined) throw new GnError(err.code, err.message, { ...err.details, build, buildDefaulted: defaulted });
    throw err;
  }
}

const QUERY_FORMATS =
  'query must be a gene and a protein change, e.g. "BRAF V600E" or "TP53 p.R273H", or a gene and a cDNA change, e.g. "KRAS c.35G>A". To annotate a genomic variant, a transcript HGVS or an rsID, use annotate_variant.';

/** A gene plus a protein or cDNA change (§4), else `INVALID_INPUT` listing those two formats (I1). */
function parseQuery(query: string): GeneInput {
  let input;
  try {
    input = parseVariant(query);
  } catch (err) {
    // parseVariant's own message lists every §4 format, most of which this tool doesn't take.
    if (err instanceof GnError && err.code === 'INVALID_INPUT') throw new GnError('INVALID_INPUT', QUERY_FORMATS);
    throw err;
  }
  if (input.kind === 'gene_protein' || input.kind === 'gene_cdna') return input;
  throw new GnError('INVALID_INPUT', QUERY_FORMATS);
}

/**
 * I3's HGVS p. filter, checked again on upstream's own annotation: search's candidate, annotated as genomic
 * HGVS, as a candidate when upstream gives `change` on the selected transcript; else why it is left out. A
 * candidate upstream can't annotate fails the call.
 */
async function checkCandidate(
  client: GenomeNexusClient,
  build: Build,
  hgvsg: string,
  transcriptId: string,
  change: string,
  query: Readonly<Record<string, string>>,
  deadline: Deadline,
): Promise<VariantCandidate | string> {
  const body = record(await client.request(build, { path: path`/annotation/${hgvsg}`, query }, deadline));
  if (body['successfully_annotated'] !== true) {
    const message = text(body['errorMessage']);
    const upstream = message === null ? {} : { upstreamText: message };
    // E7, B6: a reference mismatch is REF_MISMATCH (with no diagnostic call, which is annotate_variant's alone).
    if (message !== null && REF_MISMATCH.test(message)) {
      throw new GnError('REF_MISMATCH', `Genome Nexus (${build}) search gave ${hgvsg}, but its reference allele doesn't match ${build} when annotated, so it couldn't be checked. Check the change and the build.`, upstream);
    }
    throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) search gave ${hgvsg}, but annotating it to check it failed.`, upstream);
  }
  const summary = record(body['annotation_summary']);
  const selected = record(summary['transcriptConsequenceSummary']);
  const on = text(selected['transcriptId']);
  const protein = proteinChangeOf(selected);
  if (unversioned(on) !== unversioned(transcriptId) || protein !== change) {
    return `${hgvsg}, which upstream annotates as ${protein ?? 'no protein change'} on ${on ?? 'no transcript'}`;
  }
  const location = record(summary['genomicLocation']);
  return {
    hgvsg,
    chromosome: text(location['chromosome']),
    start: num(location['start']),
    end: num(location['end']),
    ref: allele(location['referenceAllele']),
    alt: allele(location['variantAllele']),
    transcript_id: transcriptId,
  };
}
