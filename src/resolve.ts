// Gene plus protein or cDNA change (spec §4): resolved through the selected isoform's transcript
// (I2), found with /ensembl/canonical-transcript/hgnc/{symbol}, which also resolves synonyms to the
// official symbol (F23) and answers an unknown symbol with HTTP 404 and a JSON message (I7).
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, IsoformSource } from './config.js';
import { GnError } from './errors.js';
import { UPSTREAM_PROTEIN_ID, UPSTREAM_SYMBOL, UPSTREAM_TRANSCRIPT_ID } from './input.js';
import { record, text } from './fields.js';

export interface GeneTranscript {
  /** The official symbol upstream gives, which may differ from the one asked for. */
  readonly symbol: string | null;
  readonly transcriptId: string;
  readonly proteinId: string | null;
}

export const THREE: Readonly<Record<string, string>> = {
  A: 'Ala', R: 'Arg', N: 'Asn', D: 'Asp', C: 'Cys', Q: 'Gln', E: 'Glu', G: 'Gly', H: 'His', I: 'Ile',
  L: 'Leu', K: 'Lys', M: 'Met', F: 'Phe', P: 'Pro', S: 'Ser', T: 'Thr', W: 'Trp', Y: 'Tyr', V: 'Val',
};
const TOKEN = /Ala|Arg|Asn|Asp|Cys|Gln|Glu|Gly|His|Ile|Leu|Lys|Met|Phe|Pro|Ser|Thr|Trp|Tyr|Val|Ter|delins|del|ins|dup|fs|[A-Z]|[0-9]+|[*=_()]/g;

/** A protein change with three-letter amino acids (I2): `p.V600E` → `p.Val600Glu`; `*`, `=`, `fs` and the like are kept. */
export function threeLetter(change: string): string {
  const body = change.startsWith('p.') ? change.slice(2) : change;
  return `p.${body.replace(TOKEN, (t) => THREE[t] ?? t)}`;
}

/** The selected isoform source's transcript for a gene symbol; `NOT_FOUND` for an unknown symbol (I7). */
export async function geneTranscript(
  client: GenomeNexusClient,
  build: Build,
  gene: string,
  isoform: IsoformSource,
  deadline: Deadline,
): Promise<GeneTranscript> {
  const body = await canonicalTranscript(client, build, gene, isoform, deadline);
  const transcriptId = text(body['transcriptId']);
  if (transcriptId === null) throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) gave no ${isoform} transcript for gene ${gene}.`);
  const proteinId = text(body['proteinId']);
  // X1: the transcript and protein IDs go into later requests' paths (I2), so a record with one that isn't an
  // Ensembl ID fails the call, as lookup_gene does for an unusable symbol.
  if (!UPSTREAM_TRANSCRIPT_ID.test(transcriptId) || (proteinId !== null && !UPSTREAM_PROTEIN_ID.test(proteinId))) {
    throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) gave no usable ${isoform} transcript for gene ${gene}. Try again later.`);
  }
  const symbols = body['hugoSymbols'];
  const symbol = Array.isArray(symbols) ? text(symbols[0]) : null;
  // X1: upstream's symbol goes into later requests (I3's search keyword), so only a valid one is kept.
  return { symbol: symbol !== null && UPSTREAM_SYMBOL.test(symbol) ? symbol : null, transcriptId, proteinId };
}

/**
 * The isoform source's transcript record for a gene symbol; `NOT_FOUND` for an unknown symbol (I7). Upstream gives the
 * same 404 for a gene it knows but has no transcript for on that build (LINC00473 on GRCh38, recorded), so the message
 * names both (#133).
 */
export async function canonicalTranscript(
  client: GenomeNexusClient,
  build: Build,
  gene: string,
  isoform: IsoformSource,
  deadline: Deadline,
): Promise<Record<string, unknown>> {
  try {
    return record(await client.request(build, { path: path`/ensembl/canonical-transcript/hgnc/${gene}`, query: { isoformOverrideSource: isoform } }, deadline));
  } catch (err) {
    const upstreamText = err instanceof GnError ? err.details.upstreamText : undefined;
    if (err instanceof GnError && err.details.status === 404 && upstreamText !== undefined && unknownSymbol(upstreamText, gene)) {
      throw new GnError('NOT_FOUND', `Genome Nexus on ${build} has no transcript for gene symbol ${gene}: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build.`, { status: 404, upstreamText });
    }
    throw err;
  }
}

/** I7: only a JSON `message` ending `not found: {symbol}` says the symbol is unknown. */
export function unknownSymbol(upstreamText: string, gene: string): boolean {
  try {
    const message = text(record(JSON.parse(upstreamText))['message']);
    return message !== null && message.toLowerCase().endsWith(`not found: ${gene.toLowerCase()}`);
  } catch {
    return false;
  }
}
