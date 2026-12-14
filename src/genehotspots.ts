// get_cancer_hotspots (spec A18): every hotspot keyed to any of a gene's transcripts, with a note on each
// whose numbering may differ from the selected isoform's transcript. The gene is resolved through
// /ensembl/canonical-transcript/hgnc/{symbol}, which gives the selected transcript and the official
// symbol (F23) and is the endpoint I7 reads an unknown symbol from.
import type { Deadline, GenomeNexusClient } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { hotspotSources, type DataSource, type HotspotHit } from './enrich.js';
import { GnError } from './errors.js';
import { hotspotsOfGene } from './hotspots.js';
import { GENE_SYMBOL } from './input.js';
import { GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';
import { geneTranscript } from './resolve.js';

export interface GeneHotspotsArgs {
  readonly gene: string;
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
}

export interface GeneHotspot extends HotspotHit {
  /** A18's note, when the hotspot's numbering may differ from the selected transcript's; else null. */
  readonly numbering_note: string | null;
}

export interface GeneHotspotsResult {
  readonly gene: string;
  readonly hotspots: readonly GeneHotspot[];
  /** E9's note when no hotspot is found; else null. */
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

const unversioned = (id: string | null): string | null => id?.replace(/\.\d+$/, '') ?? null;

export async function geneHotspots(client: GenomeNexusClient, config: Config, args: GeneHotspotsArgs, deadline: Deadline): Promise<GeneHotspotsResult> {
  // B3: a gene takes the configured default build.
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  const isoform = args.isoform_source ?? config.defaultIsoform;
  const versionBody = version(client, build, deadline);
  try {
    const selected = await geneTranscript(client, build, args.gene, isoform, deadline);
    // X1: an upstream symbol goes into a request only when it is a valid symbol.
    const symbol = selected.symbol !== null && GENE_SYMBOL.test(selected.symbol) ? selected.symbol : args.gene;
    const hits = await hotspotsOfGene(client, build, symbol, deadline, [selected.transcriptId]);
    const hotspots = hits.map((hit): GeneHotspot => ({ ...hit, numbering_note: numberingNote(build, hit, selected.transcriptId, isoform) }));
    const warnings: string[] = [];
    if (selected.symbol !== null && selected.symbol.toUpperCase() !== args.gene.toUpperCase()) warnings.push(`Genome Nexus resolved the gene symbol ${args.gene} to ${selected.symbol}.`);
    const others = [...new Set(hotspots.filter((h) => h.numbering_note !== null).map((h) => h.transcript_id ?? 'an unnamed transcript'))];
    // E3: numbering that may differ affects how the residues are read.
    if (others.length > 0) {
      const elsewhere = others.some((t) => unversioned(t) !== unversioned(selected.transcriptId));
      warnings.push(
        build === 'GRCh38'
          ? `On GRCh38, hotspot residues may be numbered differently from the transcripts they are keyed to (${others.join(', ')})${elsewhere ? ` and from the ${isoform} transcript ${selected.transcriptId}` : ''}: the transcript record can't show which version the hotspot data uses (for example, BRAF's ENST00000288602 annotates V600E as V640E there, while its hotspots use V600).`
          : `Hotspots keyed to ${others.join(', ')}, not the ${isoform} transcript ${selected.transcriptId}, may number residues differently from it.`,
      );
    }
    const body = await versionBody;
    return {
      gene: symbol,
      hotspots,
      note: hotspots.length === 0 ? `No cancer hotspots are keyed to any of ${symbol}'s transcripts on ${build}.` : null,
      warnings,
      provenance: {
        build,
        build_defaulted: defaulted,
        upstream_host: upstreamHost(config, build),
        genome_nexus_version: versionOf(body),
        transcript_id: selected.transcriptId,
        isoform_source: isoform,
        data_notes: build === 'GRCh38' ? [GRCH38_NOTE] : [],
        data_sources: hotspotSources(hits, body),
      },
    };
  } catch (err) {
    // B4: an error after the build was chosen names it.
    if (err instanceof GnError && err.details.build === undefined) throw new GnError(err.code, err.message, { ...err.details, build, buildDefaulted: defaulted });
    throw err;
  }
}

/** A18: a hotspot's numbering may differ when it is keyed to another transcript than the selected one, or on GRCh38. */
function numberingNote(build: Build, hit: HotspotHit, selected: string, isoform: IsoformSource): string | null {
  const same = unversioned(hit.transcript_id) === unversioned(selected);
  if (build === 'GRCh38') {
    const keyed = same ? '' : ` It is keyed to ${hit.transcript_id ?? 'an unnamed transcript'}, not the ${isoform} transcript ${selected}.`;
    return `On GRCh38 the transcript record can't show which version of ${hit.transcript_id ?? 'its transcript'} this hotspot's numbering uses, so it may differ.${keyed}`;
  }
  if (same) return null;
  return `Keyed to ${hit.transcript_id ?? 'an unnamed transcript'}, not the ${isoform} transcript ${selected}; residue numbering may differ.`;
}
