// I3: when the transcript route can't resolve a gene and protein substitution, Genome Nexus's /search
// finds the genomic variants that cause it. Its results are noisy (F7, F8, F20): IDs that aren't
// genomic HGVS, `chr`/`Chr`/`CHR` prefixes, duplicates, multi-nucleotide changes, and protein changes
// on other transcripts; `limit` is ignored. Its `hgvsp` list isn't aligned with its other lists.
import type { AnnotateArgs, Annotation } from './annotate.js';
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, IsoformSource } from './config.js';
import { GENOMIC_LEVEL, disambiguation } from './disambiguate.js';
import { INCLUDES } from './enrich.js';
import { GnError } from './errors.js';
import { record, text } from './fields.js';
import { parseVariant } from './input.js';
import { THREE, threeLetter } from './resolve.js';

const ONE: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(THREE).map(([one, three]) => [three, one]));
const AMINO = String.raw`(Ala|Arg|Asn|Asp|Cys|Gln|Glu|Gly|His|Ile|Leu|Lys|Met|Phe|Pro|Ser|Thr|Trp|Tyr|Val|[ACDEFGHIKLMNPQRSTVWY])`;
// A nonsense change (`*`, `Ter`) is a substitution too: TP53 p.Y220* needs search (GRCh37, checked live).
const SUBSTITUTION = new RegExp(String.raw`^p\.${AMINO}([1-9][0-9]{0,4})(${AMINO.slice(1, -1)}|\*|Ter)$`);

/** A single amino-acid substitution, nonsense included, as `p.X123Y` or `p.X123*` (from `p.Gln61His` too), or null. */
export function substitution(change: string): string | null {
  const m = SUBSTITUTION.exec(change);
  if (m === null) return null;
  const [, ref = '', position = '', alt = ''] = m;
  const [from, to] = [ONE[ref] ?? ref, alt === 'Ter' ? '*' : (ONE[alt] ?? alt)];
  return from === to ? null : `p.${from}${position}${to}`;
}

const SNV = /:g\.[0-9]+[ACGT]>[ACGTN]$/;

/**
 * The genomic HGVS of every variant `/search` gives for `symbol change` that changes `change` on
 * `proteinId`, sorted, in I3's order: genomic HGVS IDs only, normalized and without duplicates; only
 * those whose HGVS p. on `proteinId` is `change`; then single-nucleotide ones only when any remain (#143).
 */
export async function searchCandidates(
  client: GenomeNexusClient,
  build: Build,
  symbol: string,
  proteinId: string,
  change: string,
  deadline: Deadline,
): Promise<string[]> {
  const body = await client.request(build, { path: path`/search`, query: { keyword: `${symbol} ${change}` } }, deadline);
  // Upstream writes a stop as Ter in HGVS p. (ENSP00000269305.4:p.Tyr220Ter).
  const wanted = `${proteinId.replace(/\.[0-9]+$/, '')}:${threeLetter(change).replace(/\*$/, 'Ter')}`;
  const onProtein = (hgvsp: string) => hgvsp.replace(/^(ENSP[0-9]+)\.[0-9]+:/, '$1:') === wanted;
  // Each normalized HGVS-g, and whether any of its results gives the change on the protein.
  const found = new Map<string, boolean>();
  for (const query of Array.isArray(body) ? body : []) {
    const results = record(query)['results'];
    for (const result of Array.isArray(results) ? results : []) {
      const r = record(result);
      const id = text(r['variant']);
      const hgvsg = id === null ? null : genomic(id);
      if (hgvsg === null) continue;
      const hgvsp = Array.isArray(r['hgvsp']) ? r['hgvsp'].flatMap((h) => text(h) ?? []) : [];
      found.set(hgvsg, found.get(hgvsg) === true || hgvsp.some(onProtein));
    }
  }
  const causing = [...found.keys()].filter((h) => found.get(h) === true);
  const single = causing.filter((h) => SNV.test(h));
  // Sorted by position, then allele, so the list doesn't depend on the order search returns.
  const at = (h: string) => Number(/g\.(\d+)/.exec(h)?.[1] ?? 0);
  return (single.length > 0 ? single : causing).sort((a, b) => at(a) - at(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The ID as normalized genomic HGVS, or null when it isn't in §4's genomic HGVS format. */
function genomic(id: string): string | null {
  try {
    const parsed = parseVariant(id);
    return parsed.kind === 'genomic_hgvs' ? parsed.hgvsg : null;
  } catch {
    return null;
  }
}

export interface SearchContext {
  readonly client: GenomeNexusClient;
  readonly build: Build;
  readonly isoform: IsoformSource;
  readonly args: AnnotateArgs;
  /** The input as the user gave it, for messages, e.g. "KRAS p.Q61H". */
  readonly described: string;
  readonly gene: { readonly symbol: string; readonly transcriptId: string; readonly proteinId: string };
  /** The substitution, `p.X123Y`. */
  readonly change: string;
  /** Upstream's message for the transcript route. */
  readonly message: string | null;
  /** Warnings that lead the result, e.g. the synonym note. */
  readonly lead: readonly string[];
  readonly deadline: Deadline;
  /** Annotates genomic HGVS on the same build, without A8 when `checkNumbering` is false. */
  readonly annotate: (hgvsg: string, args: AnnotateArgs, checkNumbering: boolean) => Promise<Annotation>;
}

/** I3 and I4: one candidate is annotated as genomic HGVS; several give a needs_disambiguation row; none is NOT_FOUND. */
export async function fromSearch(ctx: SearchContext): Promise<Annotation> {
  const { gene, change, build, isoform } = ctx;
  const found = await searchCandidates(ctx.client, build, gene.symbol, gene.proteinId, change, ctx.deadline);
  if (found.length === 0) {
    throw new GnError(
      'NOT_FOUND',
      `Genome Nexus could not resolve ${ctx.described} on ${gene.symbol}'s ${isoform} transcript ${gene.transcriptId} on ${build}, ` +
        `and its search found no genomic variant that causes ${change} on ${gene.proteinId}. Check the change and upstream's message.`,
      ctx.message === null ? {} : { upstreamText: ctx.message },
    );
  }
  const searched = `Upstream couldn't resolve ${ctx.described} on ${gene.transcriptId} directly, so the genomic variant was found with Genome Nexus search`;
  // I2: the reported transcript is the selected isoform's, which the change was searched on; and search's
  // index can differ from upstream's live annotation (F21), so the change is checked too. A candidate that
  // fails the check is left out (I3's HGVS p. filter, checked again on upstream's own annotation); any other
  // failure fails the call.
  const annotated = async (hgvsg: string, args: AnnotateArgs, checkNumbering: boolean): Promise<Annotation | string> => {
    const a = await ctx.annotate(hgvsg, args, checkNumbering);
    const on = a.transcript.transcript_id?.replace(/\.[0-9]+$/, '') === gene.transcriptId.replace(/\.[0-9]+$/, '');
    if (on && a.transcript.protein_change === change) return a;
    return `${hgvsg}, which upstream annotates as ${a.transcript.protein_change ?? 'no protein change'} on ${a.transcript.transcript_id ?? 'no transcript'}`;
  };
  const none = (left: readonly string[]) =>
    new GnError(
      'NOT_FOUND',
      `Genome Nexus could not resolve ${ctx.described} on ${gene.symbol}'s ${isoform} transcript ${gene.transcriptId} on ${build}, ` +
        `and of the genomic variants its search gave, none is annotated as ${change} on it: ${left.join('; ')}.`,
      ctx.message === null ? {} : { upstreamText: ctx.message },
    );
  const single = async (hgvsg: string, dropped: readonly string[]): Promise<Annotation> => {
    const a = await annotated(hgvsg, ctx.args, true);
    if (typeof a === 'string') throw none([...dropped, a]);
    const left = dropped.map((d) => `Search also gave ${d}, so it is left out.`);
    return { ...a, warnings: [`${searched}: ${hgvsg}.`, ...left, ...ctx.lead, ...a.warnings] };
  };
  if (found.length === 1) return single(found[0] ?? '', []);
  // I4: variant-level enrichments are left out, so they aren't asked for; A8 doesn't apply.
  const includes = INCLUDES.filter((i) => ctx.args.include?.includes(i) === true && !GENOMIC_LEVEL.includes(i));
  const results = await Promise.all(found.map((h) => annotated(h, { ...ctx.args, include: includes }, false)));
  const dropped = results.filter((r): r is string => typeof r === 'string');
  const rows = results.filter((r): r is Annotation => typeof r !== 'string');
  const kept = found.filter((_, i) => typeof results[i] !== 'string');
  if (kept.length === 0) throw none(dropped);
  if (kept.length === 1) return single(kept[0] ?? '', dropped);
  const lead = [
    `${ctx.described} is caused by ${kept.length} genomic variants on ${gene.transcriptId} (${build}): ${kept.join(', ')}. ` +
      'Choose one and annotate it by its HGVS-g: only fields that all of them share are given here, and variant-level data (ClinVar, population frequency) is left out.',
    `${searched}.`,
    ...dropped.map((d) => `Search also gave ${d}, so it is left out.`),
    ...ctx.lead,
  ];
  return disambiguation(rows, kept, includes, lead);
}
