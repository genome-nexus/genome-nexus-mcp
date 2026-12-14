// I4: a protein change caused by several genomic variants gives one row with the fields every
// candidate's annotation shares, chosen in session: null, or unavailable for an enrichment, where
// they differ; and the candidates, for the agent to choose from. Ambiguity is not an error.
import type { Annotation, Prediction, TranscriptRow } from './annotate.js';
import { GRCH38_HOTSPOTS_MISSED, sourcesOf, type Enrichments, type Include } from './enrich.js';
import { isCrossCheckWarning } from './hotspots.js';

/** Data about the exact variant, which a needs_disambiguation row leaves out. */
export const GENOMIC_LEVEL: readonly Include[] = ['clinvar', 'population_frequency'];

/** I4: the fields every candidate's annotation shares (null, or unavailable, where they differ), and the candidates. */
export function disambiguation(rows: readonly Annotation[], found: readonly string[], includes: readonly Include[], lead: readonly string[]): Annotation {
  const first = rows[0];
  if (first === undefined) throw new Error('no candidates');
  const key = (v: unknown) => JSON.stringify(v) ?? 'undefined';
  const agreed = <T>(get: (a: Annotation) => T): T | undefined => (rows.every((a) => key(get(a)) === key(get(first))) ? get(first) : undefined);
  const field = <T>(get: (a: Annotation) => T | null): T | null => agreed(get) ?? null;
  const samePlace = agreed((a) => [a.variant.chromosome, a.variant.start, a.variant.end]) !== undefined;
  const none: Prediction = { score: null, prediction: null };
  const enriched: Record<string, unknown> = {};
  const warnings = [...lead];
  // E2: a source whose data this row doesn't report isn't listed.
  const hidden = new Set<string>();
  for (const include of includes) {
    const value = agreed((a) => a.enrichments?.[include]);
    enriched[include] = value ?? { status: 'unavailable' };
    if (value === undefined) {
      warnings.push(`The candidates' ${include} results differ, so they are unavailable here; annotate one candidate for them.`);
      for (const s of sourcesOf(include)) hidden.add(s);
    }
  }
  const prediction = (name: 'sift' | 'polyphen' | 'alphamissense'): Prediction => {
    const value = agreed((a) => a.predictions[name]);
    if (value === undefined) for (const s of sourcesOf(name)) hidden.add(s);
    return value ?? none;
  };
  const predictions = { sift: prediction('sift'), polyphen: prediction('polyphen'), alphamissense: prediction('alphamissense') };
  // A7: with transcripts "all", one row per transcript every candidate gives, each field null where they differ.
  const transcripts = mergeRows(rows.map((a) => a.transcripts));
  if (first.transcripts !== undefined && transcripts === undefined) {
    warnings.push('The candidates give different transcripts, so transcripts "all" is not given; annotate one candidate for it.');
  }
  // A5's and A3's GRCh38 hotspot warnings describe one candidate's hotspots, so they go when the candidates' hotspots differ.
  const differ = includes.includes('hotspots') && agreed((a) => a.enrichments?.hotspots) === undefined;
  for (const warning of rows.flatMap((a) => a.warnings)) {
    if (!warnings.includes(warning) && !(differ && (isCrossCheckWarning(warning) || warning === GRCH38_HOTSPOTS_MISSED))) warnings.push(warning);
  }
  const sources = new Map(rows.flatMap((a) => a.provenance.data_sources).filter((d) => !hidden.has(d.source)).map((d) => [d.source, d]));
  const link = agreed((a) => a.oncokb_link);
  return {
    status: 'needs_disambiguation',
    candidates: rows.map((a, i) => ({
      hgvsg: found[i] ?? '',
      input: found[i] ?? '',
      chromosome: a.variant.chromosome,
      start: a.variant.start,
      end: a.variant.end,
      ref: a.variant.ref,
      alt: a.variant.alt,
      hgvsc: a.transcript.hgvsc,
      consequence: a.transcript.consequence,
      protein_change: a.transcript.protein_change,
    })),
    variant: {
      hgvsg: null,
      chromosome: field((a) => a.variant.chromosome),
      start: field((a) => a.variant.start),
      end: field((a) => a.variant.end),
      // Alleles only at a shared position: an allele without its position means nothing.
      ref: samePlace ? field((a) => a.variant.ref) : null,
      alt: samePlace ? field((a) => a.variant.alt) : null,
      type: field((a) => a.variant.type),
    },
    gene: { symbol: field((a) => a.gene.symbol), entrez_id: field((a) => a.gene.entrez_id) },
    transcript: {
      transcript_id: field((a) => a.transcript.transcript_id),
      refseq_id: field((a) => a.transcript.refseq_id),
      hgvsc: field((a) => a.transcript.hgvsc),
      hgvsp: field((a) => a.transcript.hgvsp),
      protein_change: field((a) => a.transcript.protein_change),
      consequence: field((a) => a.transcript.consequence),
      variant_classification: field((a) => a.transcript.variant_classification),
      exon: field((a) => a.transcript.exon),
    },
    predictions,
    ...(transcripts === undefined ? {} : { transcripts }),
    ...(link === undefined ? {} : { oncokb_link: link }),
    ...(includes.length === 0 ? {} : { enrichments: enriched as Enrichments }),
    warnings,
    provenance: { ...first.provenance, transcript_id: field((a) => a.provenance.transcript_id), data_sources: [...sources.values()] },
  };
}

/** A7's rows merged across candidates, or undefined when they weren't asked for or list different transcripts. */
function mergeRows(lists: readonly (readonly TranscriptRow[] | undefined)[]): TranscriptRow[] | undefined {
  const [first, ...rest] = lists;
  if (first === undefined) return undefined;
  const ids = (list: readonly TranscriptRow[] | undefined) => list?.map((t) => t.transcript_id).join(',');
  if (rest.some((list) => ids(list) !== ids(first))) return undefined;
  return first.map((row, i) => {
    const others = rest.map((list) => list?.[i]);
    const same = <K extends 'protein_change' | 'consequence'>(k: K) => (others.every((o) => o?.[k] === row[k]) ? row[k] : null);
    return { transcript_id: row.transcript_id, protein_change: same('protein_change'), consequence: same('consequence'), selected: row.selected };
  });
}
