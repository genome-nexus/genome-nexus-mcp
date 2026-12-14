// A8's protein-numbering check: the reference transcript's protein change, compared with the selected one's.
import type { Deadline, GenomeNexusClient, UpstreamPath } from './client.js';
import type { Build, IsoformSource } from './config.js';
import { GnError } from './errors.js';
import { record, text } from './fields.js';

/** Starts A8's warning when only the position differs; other warnings key off it. */
const NUMBERING_DIFFERS = 'Protein numbering differs between isoforms';

/**
 * The short protein change, or null. Upstream fills `hgvspShort` with a placeholder such as
 * `p.*126*` for intronic and other non-coding variants, with `hgvsp` null; only a splice-site
 * change (`p.X126_splice`) is real without `hgvsp`.
 */
export function proteinChangeOf(summary: Record<string, unknown>): string | null {
  const short = text(summary['hgvspShort']);
  return text(summary['hgvsp']) !== null || summary['variantClassification'] === 'Splice_Site' ? short : null;
}

/**
 * A8: compare the selected transcript's protein change with the reference transcript's, which is the
 * one upstream selects by default (`uniprot`), or the `mskcc` one when `uniprot` is selected. A failed
 * or late reference request gives a warning and never fails the call (A8 takes precedence over E5b).
 * With no selected protein change, the request is only for A5's mskcc numbering, and gives no note.
 */
export async function numberingWarning(
  client: GenomeNexusClient,
  build: Build,
  target: UpstreamPath,
  isoform: IsoformSource,
  selected: { readonly transcriptId: string | null; readonly proteinChange: string | null; readonly gene: string | null },
  deadline: Deadline,
): Promise<{ readonly note: string | null; readonly other: Reference | null }> {
  const reference: IsoformSource = isoform === 'uniprot' ? 'mskcc' : 'uniprot';
  const named = reference === 'uniprot' ? "the uniprot transcript (upstream's default)" : 'the mskcc transcript';
  let body: Record<string, unknown>;
  try {
    body = record(await client.request(build, { path: target, query: { isoformOverrideSource: reference, fields: 'annotation_summary' } }, deadline));
  } catch (e) {
    if (!(e instanceof GnError)) throw e;
    const why = e.code === 'UPSTREAM_TIMEOUT' ? "that request didn't finish in time" : 'that request failed';
    return { note: selected.proteinChange === null ? null : `Protein numbering wasn't checked against ${named}: ${why}.`, other: null };
  }
  if (body['successfully_annotated'] !== true) return { note: selected.proteinChange === null ? null : `Protein numbering wasn't checked against ${named}: that request failed.`, other: null };
  const other = record(record(body['annotation_summary'])['transcriptConsequenceSummary']);
  const otherChange = proteinChangeOf(other);
  const found: Reference = { transcriptId: text(other['transcriptId']), proteinChange: otherChange, gene: text(other['hugoGeneSymbol']), summary: other };
  return { note: selected.proteinChange === null ? null : numberingNote({ ...selected, proteinChange: selected.proteinChange }, found, isoform, reference), other: found };
}

/** The reference transcript's change, for A8's note and A5's mskcc numbering. */
interface Reference {
  readonly transcriptId: string | null;
  readonly proteinChange: string | null;
  readonly gene: string | null;
  readonly summary: Record<string, unknown>;
}

function numberingNote(
  selected: { readonly transcriptId: string | null; readonly proteinChange: string; readonly gene: string | null },
  found: Reference,
  isoform: IsoformSource,
  reference: IsoformSource,
): string | null {
  const otherChange = found.proteinChange;
  if (otherChange === null || otherChange === selected.proteinChange) return null;
  const otherId = found.transcriptId ?? 'its transcript';
  const here = `${selected.proteinChange} on ${selected.transcriptId ?? 'the selected transcript'} (${isoform})`;
  // Overlapping genes: the reference transcript is in another gene, so its change is not the same one.
  const otherGene = found.gene;
  if (selected.gene !== null && otherGene !== null && otherGene !== selected.gene) {
    return (
      `Protein change differs between isoform sources: ${here} is ${otherChange} on ${otherId}, in gene ${otherGene} (${reference}). ` +
      `The two isoform sources pick transcripts in different genes; use the gene and protein change that match your source.`
    );
  }
  // The same amino acids at another position is a numbering difference; anything else is a different change.
  const numberingOnly = selected.proteinChange.replace(/\d+/g, '#') === otherChange.replace(/\d+/g, '#');
  return (
    `${numberingOnly ? NUMBERING_DIFFERS : 'Protein change differs between isoforms'}: ${here} is ${otherChange} on ${otherId} (${reference}). ` +
    'Use the protein change that matches the transcript your source uses.'
  );
}
