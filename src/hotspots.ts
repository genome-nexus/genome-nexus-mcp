// A5: when upstream's hotspot annotation returns none, cross-check the gene's hotspots across all its
// transcripts (/ensembl/transcript, then /cancer_hotspots/transcript; neither takes an isoform source),
// matching as upstream's own filter does (HotspotFilter.java: residue overlap and the type of any
// consequence term), plus the reference amino acid (#67).
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build } from './config.js';
import { GRCH38_HOTSPOTS_MISSED, hotspots, type Enrichments, type HotspotHit, type HotspotsEnrichment } from './enrich.js';
import { GnError } from './errors.js';
import { num, record, text } from './fields.js';
import { UPSTREAM_SYMBOL, UPSTREAM_TRANSCRIPT_ID } from './input.js';
import { LATE } from './numbering.js';

type Kind = 'missense' | 'splice' | 'inframe';

/** The variant on one transcript, as A5 compares it. */
export interface Compared {
  readonly transcriptId: string | null;
  /** How the warning names it: the protein change, else the cDNA change. */
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly kinds: ReadonlySet<Kind>;
  /** The reference and variant amino acids from start to end, when upstream gives one per position for each. */
  readonly ref: string | null;
  readonly alt: string | null;
  /** The selected isoform's transcript, or the `mskcc` isoform's when another source is selected. */
  readonly isoform: 'selected' | 'mskcc';
}

// Upstream's classification of each consequence term (VariantClassificationResolver.java), by A5's types.
const TERM_KINDS: Readonly<Record<string, Kind>> = {
  missense_variant: 'missense',
  conservative_missense_variant: 'missense',
  rare_amino_acid_variant: 'missense',
  splice_acceptor_variant: 'splice',
  splice_donor_variant: 'splice',
  transcript_ablation: 'splice',
  exon_loss_variant: 'splice',
  splice_region_variant: 'splice',
  splice_donor_region_variant: 'splice',
  splice_donor_5th_base_variant: 'splice',
  coding_transcript_variant: 'missense',
  inframe_insertion: 'inframe',
  inframe_deletion: 'inframe',
  disruptive_inframe_insertion: 'inframe',
  disrupting_inframe_deletion: 'inframe',
};

/** The variant-level facts upstream classifies two terms by: its variant type and genomic alleles. */
export interface VariantFacts {
  readonly variantType: string | null;
  readonly ref: string | null;
  readonly alt: string | null;
}

/**
 * A term's type as upstream classifies it, or null. protein_altering_variant and coding_sequence_variant
 * are in-frame for an insertion or deletion whose alleles differ in length by a multiple of three ('-'
 * counting as empty), neither for another insertion or deletion, and missense otherwise; with no variant
 * type, only splice terms count.
 */
function kindOf(term: string, facts: VariantFacts): Kind | null {
  const type = facts.variantType?.toUpperCase() ?? null;
  if (type === null && TERM_KINDS[term] !== 'splice') return null;
  if (term === 'protein_altering_variant' || term === 'coding_sequence_variant') {
    if (type !== 'INS' && type !== 'DEL') return 'missense';
    const length = (a: string | null) => (a === null || a === '-' ? 0 : a.length);
    return facts.ref !== null && facts.alt !== null && Math.abs(length(facts.ref) - length(facts.alt)) % 3 === 0 ? 'inframe' : null;
  }
  return TERM_KINDS[term] ?? null;
}

/** One amino acid per position from start to end, or null. */
const perPosition = (aminoAcids: string | null, start: number, end: number) => (aminoAcids !== null && aminoAcids.length === end - start + 1 ? aminoAcids : null);

/**
 * The variant on one transcript, from its annotation summary, or null when A5 can match nothing: no
 * `proteinPosition` (which already gives a duplication's or splice change's range), or no term of a
 * type A5 matches.
 */
export function compared(summary: Record<string, unknown>, isoform: Compared['isoform'], facts: VariantFacts): Compared | null {
  const terms = (text(summary['consequenceTerms']) ?? '').split(',').map((t) => t.trim().toLowerCase());
  const kinds = new Set<Kind>(terms.flatMap((t) => kindOf(t, facts) ?? []));
  const position = record(summary['proteinPosition']);
  const start = num(position['start']) ?? num(position['end']);
  const end = num(position['end']) ?? start;
  if (start === null || end === null || kinds.size === 0) return null;
  const ref = perPosition(text(summary['aminoAcidRef']), start, end);
  const alt = perPosition(text(summary['aminoAcidAlt']), start, end);
  const label = text(summary['hgvspShort']) ?? text(summary['hgvsc']) ?? 'the variant';
  return { transcriptId: text(summary['transcriptId']), label, start, end, kinds, ref: ref !== null && alt !== null ? ref : null, alt: ref !== null ? alt : null, isoform };
}

/** Whether a hotspot record matches the variant on a transcript (A5). Other record types match none. */
export function matches(v: Compared, hit: Pick<HotspotHit, 'type' | 'residue'>): boolean {
  const residue = hit.residue ?? '';
  const numbers = (residue.match(/\d+/g) ?? []).map(Number);
  const first = numbers[0];
  const last = numbers[numbers.length - 1];
  if (first === undefined || last === undefined || v.start > last || v.end < first) return false;
  if (hit.type === 'single residue' || hit.type === '3d') {
    if (!v.kinds.has('missense')) return false;
    // Not in upstream's filter: the hotspot's reference amino acid is the transcript's there, and the variant
    // changes it; skipped where upstream doesn't give one amino acid per position.
    const named = /^([A-Z])\d+$/.exec(residue)?.[1];
    if (v.ref === null || v.alt === null || named === undefined || first !== last) return true;
    const at = first - v.start;
    return at < 0 || at >= v.ref.length || (v.ref[at] === named && v.alt[at] !== named);
  }
  if (hit.type === 'splice site') return v.kinds.has('splice');
  return hit.type === 'in-frame indel' && v.kinds.has('inframe');
}

export interface CrossCheck {
  readonly hotspots: HotspotsEnrichment;
  readonly warnings: readonly string[];
}

/** The gene's hotspots, or why a request for them failed. */
export type GeneHotspots = readonly HotspotHit[] | { readonly failed: string };

/**
 * Every hotspot keyed to any of the gene's transcripts, each listed once (A5, A18). Failures are thrown, and so is
 * an answer of another shape: upstream gives each transcript with no hotspots an empty list, so a missing list is
 * "unavailable", not "none found".
 */
export async function hotspotsOfGene(client: GenomeNexusClient, build: Build, gene: string, deadline: Deadline, alsoQuery: readonly string[] = []): Promise<HotspotHit[]> {
  const unexpected = (what: string) =>
    new GnError('UPSTREAM_ERROR', `Genome Nexus for ${build} answered ${what} in an unexpected form, so ${gene}'s hotspots are unavailable. Try again later.`, {});
  const listed = await client.request(build, { path: path`/ensembl/transcript`, query: { hugoSymbol: gene } }, deadline);
  if (!Array.isArray(listed)) throw unexpected("the request for the gene's transcripts");
  const ids = [...new Set([...listed.map((t) => text(record(t)['transcriptId'])).filter((id): id is string => id !== null), ...alsoQuery])];
  if (ids.length === 0) return [];
  const body = await client.request(build, { method: 'POST', path: path`/cancer_hotspots/transcript`, body: ids }, deadline);
  const lists = Array.isArray(body) ? body.map((entry) => record(entry)['hotspots']) : null;
  if (lists === null || lists.some((l) => !Array.isArray(l))) throw unexpected('the hotspot request');
  const found = hotspots(lists);
  return found.status === 'found' ? [...found.hits] : [];
}

/** X1: an Ensembl transcript ID from upstream, sent in a request body only when it looks like one. */
const ensemblTranscript = (id: string | null): string | null => (id !== null && UPSTREAM_TRANSCRIPT_ID.test(id) ? id : null);

/**
 * A5's gene hotspots. A failed request, or one not finished by the call's deadline, gives why instead of
 * failing the call (A5, E5b).
 */
async function geneHotspots(client: GenomeNexusClient, build: Build, gene: string, selected: string | null, deadline: Deadline): Promise<GeneHotspots> {
  // X1: the symbol is upstream's, so it goes into a request only when it is a valid one.
  if (!UPSTREAM_SYMBOL.test(gene)) return { failed: "couldn't run, because upstream's gene symbol isn't a valid one" };
  try {
    // As get_cancer_hotspots does, the selected transcript is asked for too, in case the gene's list leaves it out.
    return await hotspotsOfGene(client, build, gene, deadline, selected === null ? [] : [selected]);
  } catch (e) {
    if (!(e instanceof GnError)) throw e;
    return { failed: e.code === 'UPSTREAM_TIMEOUT' ? "didn't finish in time" : 'failed' };
  }
}

/** The warnings A5 adds, so I4 can leave them out when its candidates' hotspots differ. */
const CROSS_CHECK_WARNING = /^(Upstream's hotspot annotation found none|Possible hotspot|The hotspot cross-check compared)/;
export const isCrossCheckWarning = (warning: string): boolean => CROSS_CHECK_WARNING.test(warning);

const unversioned = (id: string | null): string | null => id?.replace(/\.\d+$/, '') ?? null;

/**
 * A5. A match is confirmed only on GRCh37, keyed to the transcript the variant was annotated on, in
 * that transcript's own numbering; any other match is possible.
 */
export function crossCheck(build: Build, gene: string, variants: readonly Compared[], hits: GeneHotspots): CrossCheck {
  if ('failed' in hits) {
    return {
      hotspots: { status: 'unavailable' },
      warnings: [`Upstream's hotspot annotation found none, and the cross-check across ${UPSTREAM_SYMBOL.test(gene) ? `${gene}'s` : "the gene's"} transcripts ${hits.failed}, so hotspots are unavailable for this call.`],
    };
  }
  const selected = variants.find((v) => v.isoform === 'selected');
  const confirmed: HotspotHit[] = [];
  const possible: { hit: HotspotHit; by: Compared }[] = [];
  for (const hit of hits) {
    const by = variants.find((v) => matches(v, hit));
    if (by === undefined) continue;
    const own = build === 'GRCh37' && by.isoform === 'selected' && unversioned(hit.transcript_id) === unversioned(by.transcriptId);
    if (own) confirmed.push(hit);
    else possible.push({ hit, by });
  }
  if (confirmed.length === 0 && possible.length === 0) return { hotspots: { status: 'none_found' }, warnings: [] };
  const warnings: string[] = [];
  const list = (hs: readonly HotspotHit[]) => hs.map((h) => `${h.residue ?? '?'} (${h.type ?? 'type unknown'})`).join(', ');
  if (confirmed.length > 0) {
    warnings.push(
      `Upstream's hotspot annotation found none; the cross-check across ${gene}'s transcripts found ${list(confirmed)} on ${selected?.transcriptId ?? 'the selected transcript'}, the transcript this variant was annotated on, in its own numbering.`,
    );
  }
  if (possible.length > 0) {
    const keyed = [...new Set(possible.map((p) => p.hit.transcript_id ?? 'an unnamed transcript'))];
    const transcripts = keyed.join(', ');
    const how = [...new Set(possible.map((p) => `${p.by.label} on ${p.by.transcriptId ?? 'its transcript'} (${p.by.isoform === 'mskcc' ? 'mskcc' : 'selected'})`))].join(' and ');
    warnings.push(
      `Possible hotspot${confirmed.length > 0 ? ' too' : ''}: upstream's hotspot annotation found none, but the cross-check across ${gene}'s transcripts matched ${how} with ${list(possible.map((p) => p.hit))}, keyed to ${transcripts}. ` +
        `${keyed.length === 1 ? "That transcript's" : "Those transcripts'"} numbering may differ from this variant's${build === 'GRCh38' ? `, and on GRCh38 the hotspot data may use another version of ${keyed.length === 1 ? 'it' : 'them'}` : ''}, so this is not confirmed.`,
    );
  }
  return confirmed.length > 0
    ? { hotspots: { status: 'found', found_by: 'cross_check', hits: confirmed }, warnings }
    : { hotspots: { status: 'possible', found_by: 'cross_check', hits: possible.map((p) => p.hit) }, warnings };
}

/** The variant A5 compares, on one transcript. */
export interface CrossCheckVariant {
  readonly gene: string | null;
  readonly selected: Record<string, unknown>;
  readonly facts: VariantFacts;
}

/**
 * Starts A5's requests for a mapped annotation when upstream found no hotspot and the variant has a
 * gene and a change A5 can match on the selected transcript, or may on the `mskcc` one (`mskccToCome`),
 * whose summary comes later from A8's reference request. Null when A5 doesn't apply. Started without
 * waiting for A8, so a late reference request leaves A5 to finish (A8, E5b).
 */
export function startCrossCheck(
  client: GenomeNexusClient,
  build: Build,
  enriched: Enrichments,
  variant: CrossCheckVariant,
  mskccToCome: boolean,
  deadline: Deadline,
): Promise<GeneHotspots> | null {
  if (enriched.hotspots?.status !== 'none_found' || variant.gene === null) return null;
  if (!mskccToCome && compared(variant.selected, 'selected', variant.facts) === null) return null;
  const fetching = geneHotspots(client, build, variant.gene, ensemblTranscript(text(variant.selected['transcriptId'])), deadline);
  fetching.catch(() => undefined); // awaited in withCrossCheck; until then, a failure isn't unhandled
  return fetching;
}

/** Whether upstream sent a hotspots block with no hit for a variant in a gene, so A5 may run. */
export const mayCrossCheck = (body: Record<string, unknown>, gene: string | null): boolean =>
  gene !== null && 'hotspots' in body && hotspots(record(body['hotspots'])['annotation']).status === 'none_found';

/** The `mskcc` transcript's summary for A5: given, not needed (null), or missing, with why. */
export type MskccSummary = Record<string, unknown> | null | { readonly missing: string };

/** The `mskcc` summary A5 compares, from A8's reference request (`other`), when uniprot is selected; none was sent for a late batch row (A8). */
export function mskccSummary(other: { readonly gene: string | null; readonly summary: Record<string, unknown> } | null, gene: string | null, late = false): MskccSummary {
  if (late) return { missing: `it wasn't requested, because ${LATE}` };
  if (other === null) return { missing: "its annotation request failed or didn't finish in time" };
  if (other.gene !== gene) return { missing: `upstream annotates the variant on it in another gene, ${other.gene ?? 'unnamed'}` };
  return other.summary;
}

/**
 * A5 applied to a mapped annotation, with the `mskcc` summary when uniprot is selected. A comparison
 * A5 asks for but couldn't make is said: with only the `mskcc` one possible, hotspots are unavailable
 * (A4: never as no data). Drops A3's GRCh38 "may be wrong" warning once the status isn't none found.
 */
export async function withCrossCheck(
  build: Build,
  enriched: Enrichments,
  variant: CrossCheckVariant & { readonly mskcc: MskccSummary },
  fetching: Promise<GeneHotspots> | null,
  warnings: string[],
): Promise<Enrichments> {
  const { facts, mskcc, gene } = variant;
  if (fetching === null || gene === null) return enriched;
  const hits = await fetching;
  const missing = mskcc !== null && 'missing' in mskcc ? mskcc.missing : null;
  const selected = compared(variant.selected, 'selected', facts);
  const variants = [selected, mskcc === null || missing !== null ? null : compared(mskcc, 'mskcc', facts)].filter((v): v is Compared => v !== null);
  const on = text(variant.selected['transcriptId']) ?? 'the selected transcript';
  let checked: CrossCheck;
  if (variants.length > 0) {
    checked = crossCheck(build, gene, variants, hits);
    if (missing !== null && checked.hotspots.status !== 'unavailable') checked = { ...checked, warnings: [...checked.warnings, `The hotspot cross-check compared this variant on ${on} only, not on the mskcc transcript: ${missing}.`] };
  } else if (missing !== null) {
    const why = `Upstream's hotspot annotation found none, and the cross-check could compare this variant only on the mskcc transcript, which wasn't available (${missing}), so hotspots are unavailable for this call.`;
    checked = { hotspots: { status: 'unavailable' }, warnings: [why] };
  } else {
    return enriched;
  }
  const stale = warnings.indexOf(GRCH38_HOTSPOTS_MISSED);
  if (checked.hotspots.status !== 'none_found' && stale >= 0) warnings.splice(stale, 1);
  warnings.push(...checked.warnings);
  return { ...enriched, hotspots: checked.hotspots };
}
