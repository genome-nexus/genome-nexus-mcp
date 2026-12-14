// lookup_gene (spec A16): a gene's symbol, Entrez and Ensembl IDs, the selected isoform's transcript, and A8's
// reference transcript when it differs. The gene comes from /ensembl/canonical-gene/hgnc|entrez, which answers an
// unknown symbol or Entrez ID with HTTP 404 and an empty body (I7); the transcripts from
// /ensembl/canonical-transcript/hgnc/{symbol}, asked for the official symbol.
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { geneSources, type DataSource } from './enrich.js';
import { GnError } from './errors.js';
import { UPSTREAM_GENE_ID, UPSTREAM_SYMBOL } from './input.js';
import { num, record, text } from './fields.js';
import { GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';
import { canonicalTranscript } from './resolve.js';

export interface LookupGeneArgs {
  readonly gene: string;
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
}

export interface TranscriptInfo {
  readonly transcript_id: string;
  readonly protein_id: string | null;
  readonly refseq_mrna_id: string | null;
  readonly protein_length: number | null;
}

export interface LookupGeneResult {
  readonly gene: { readonly symbol: string; readonly entrez_gene_id: string | null; readonly ensembl_gene_id: string | null };
  readonly transcript: TranscriptInfo;
  /** A8's reference transcript, when it differs from the selected one and its lookup succeeded; else null. */
  readonly reference_transcript: (TranscriptInfo & { readonly isoform_source: IsoformSource; readonly note: string }) | null;
  readonly warnings: readonly string[];
  readonly provenance: {
    readonly build: Build;
    readonly build_defaulted: boolean;
    readonly upstream_host: string;
    readonly genome_nexus_version: string | null;
    /** E1: the selected transcript, as in `transcript`. */
    readonly transcript_id: string;
    readonly isoform_source: IsoformSource;
    readonly data_notes: readonly string[];
    readonly data_sources: readonly DataSource[];
  };
}

/** An Entrez gene ID is all digits; anything else is a symbol (X1 has checked the characters). */
export const ENTREZ_ID = /^[0-9]{1,10}$/;

export async function lookupGene(client: GenomeNexusClient, config: Config, args: LookupGeneArgs, deadline: Deadline): Promise<LookupGeneResult> {
  // B3: a gene takes the configured default build.
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  const isoform = args.isoform_source ?? config.defaultIsoform;
  // A8's reference: upstream's default (uniprot), or mskcc when uniprot is selected.
  const reference: IsoformSource = isoform === 'uniprot' ? 'mskcc' : 'uniprot';
  const versionBody = version(client, build, deadline);
  try {
    const gene = await canonicalGene(client, build, args.gene, deadline);
    // The reference request runs alongside; its failure, or lateness at the call's deadline, is a warning (A16, E5b).
    const referenceLookup = transcriptOf(client, build, gene.symbol, reference, deadline).then(
      (t) => ({ t }),
      (err: unknown) => {
        if (!(err instanceof GnError)) throw err;
        return { failed: err.code === 'UPSTREAM_TIMEOUT' ? "that request didn't finish in time" : 'that request failed' };
      },
    );
    const selected = await transcriptOf(client, build, gene.symbol, isoform, deadline).catch((err: unknown) => {
      // I7 from canonical-transcript, after canonical-gene found the gene: name what the caller gave.
      if (err instanceof GnError && err.code === 'NOT_FOUND') {
        throw new GnError('NOT_FOUND', `Genome Nexus on ${build} knows gene ${args.gene}${gene.symbol === args.gene ? '' : ` (${gene.symbol})`} but has no ${isoform} transcript for it. Check the build.`, err.details);
      }
      throw err;
    });
    const ref = await referenceLookup;
    const warnings: string[] = [];
    if (gene.symbol.toUpperCase() !== args.gene.toUpperCase() && !ENTREZ_ID.test(args.gene)) warnings.push(`Genome Nexus resolved the gene symbol ${args.gene} to ${gene.symbol}.`);
    let referenceTranscript: LookupGeneResult['reference_transcript'] = null;
    if ('failed' in ref) {
      warnings.push(`The reference transcript (${reference}) wasn't checked: ${ref.failed}. Protein positions on it may be numbered differently from ${selected.transcript_id}.`);
    } else if (ref.t.transcript_id !== selected.transcript_id) {
      referenceTranscript = { ...ref.t, isoform_source: reference, note: referenceNote(selected, ref.t, isoform, reference) };
      // E3: numbering that may differ affects how protein positions are read.
      warnings.push(referenceTranscript.note);
    }
    const body = await versionBody;
    return {
      gene: { symbol: gene.symbol, entrez_gene_id: gene.entrez, ensembl_gene_id: gene.ensembl },
      transcript: selected,
      reference_transcript: referenceTranscript,
      warnings,
      provenance: {
        build,
        build_defaulted: defaulted,
        upstream_host: upstreamHost(config, build),
        genome_nexus_version: versionOf(body),
        transcript_id: selected.transcript_id,
        isoform_source: isoform,
        data_notes: build === 'GRCh38' ? [GRCH38_NOTE] : [],
        data_sources: geneSources(body),
      },
    };
  } catch (err) {
    // B4: an error after the build was chosen names it.
    if (err instanceof GnError && err.details.build === undefined) throw new GnError(err.code, err.message, { ...err.details, build, buildDefaulted: defaulted });
    throw err;
  }
}

/** The gene from canonical-gene; `NOT_FOUND` only for that endpoint's 404 with an empty body (I7). */
async function canonicalGene(client: GenomeNexusClient, build: Build, gene: string, deadline: Deadline) {
  const entrez = ENTREZ_ID.test(gene);
  let body: Record<string, unknown>;
  try {
    body = record(await client.request(build, { path: entrez ? path`/ensembl/canonical-gene/entrez/${gene}` : path`/ensembl/canonical-gene/hgnc/${gene}` }, deadline));
  } catch (err) {
    if (err instanceof GnError && err.code === 'UPSTREAM_ERROR' && err.details.status === 404 && err.details.upstreamText === undefined) {
      throw new GnError('NOT_FOUND', `${entrez ? 'Entrez gene ID' : 'Gene symbol'} ${gene} is not known to Genome Nexus on ${build}. ${entrez ? 'Check the ID and the build, or give the official HGNC symbol.' : 'Check the symbol and the build: give the official HGNC symbol.'}`, { status: 404 });
    }
    throw err;
  }
  const symbol = text(body['hugoSymbol']);
  // X1: upstream's symbol goes into the next requests, so it must be a valid symbol.
  if (symbol === null || !UPSTREAM_SYMBOL.test(symbol)) throw new GnError('UPSTREAM_ERROR', `Genome Nexus for ${build} gave no usable gene symbol for ${gene}. Try again later.`);
  // A geneId that isn't an Ensembl gene ID (GRCh38 gives "NaN" for LINC00473) is reported as none, not passed on.
  const ensembl = text(body['geneId']);
  return { symbol, entrez: text(body['entrezGeneId']), ensembl: ensembl !== null && UPSTREAM_GENE_ID.test(ensembl) ? ensembl : null };
}

/** An isoform source's transcript for a known symbol. */
async function transcriptOf(client: GenomeNexusClient, build: Build, symbol: string, isoform: IsoformSource, deadline: Deadline): Promise<TranscriptInfo> {
  const body = await canonicalTranscript(client, build, symbol, isoform, deadline);
  const transcriptId = text(body['transcriptId']);
  if (transcriptId === null) throw new GnError('UPSTREAM_ERROR', `Genome Nexus for ${build} gave no ${isoform} transcript for ${symbol}. Try again later.`);
  return { transcript_id: transcriptId, protein_id: text(body['proteinId']), refseq_mrna_id: text(body['refseqMrnaId']), protein_length: num(body['proteinLength']) };
}

function referenceNote(selected: TranscriptInfo, ref: TranscriptInfo, isoform: IsoformSource, reference: IsoformSource): string {
  const named = reference === 'uniprot' ? "uniprot, upstream's default" : 'mskcc';
  const lengths =
    selected.protein_length !== null && ref.protein_length !== null && selected.protein_length !== ref.protein_length
      ? ` Its protein is ${ref.protein_length} residues long, against ${selected.protein_length}.`
      : '';
  return `The reference transcript ${ref.transcript_id} (${named}) differs from the ${isoform} transcript ${selected.transcript_id}: protein positions on it may be numbered differently.${lengths}`;
}
