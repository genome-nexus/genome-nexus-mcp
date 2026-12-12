// I3: when the transcript route can't resolve a gene and protein substitution, Genome Nexus's /search
// finds the genomic variants that cause it. Its results are noisy (F7, F8, F20): IDs that aren't
// genomic HGVS, `chr`/`Chr`/`CHR` prefixes, duplicates, multi-nucleotide changes, and protein changes
// on other transcripts; `limit` is ignored. Its `hgvsp` list isn't aligned with its other lists.
import type { AnnotateArgs, Annotation } from './annotate.js';
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, IsoformSource } from './config.js';
import { GENOMIC_LEVEL, disambiguation } from './disambiguate.js';
import { GnError } from './errors.js';
import { record, text } from './fields.js';
import { parseVariant } from './input.js';
import { THREE, threeLetter } from './resolve.js';

const ONE: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(THREE).map(([one, three]) => [three, one]));
const AMINO = String.raw`(Ala|Arg|Asn|Asp|Cys|Gln|Glu|Gly|His|Ile|Leu|Lys|Met|Phe|Pro|Ser|Thr|Trp|Tyr|Val|[ACDEFGHIKLMNPQRSTVWY])`;
const SUBSTITUTION = new RegExp(String.raw`^p\.${AMINO}([1-9][0-9]{0,4})${AMINO}$`);

/** A single amino-acid substitution as `p.X123Y` (from `p.Gln61His` too), or null for any other change. */
export function substitution(change: string): string | null {
  const m = SUBSTITUTION.exec(change);
  if (m === null) return null;
  const [, ref = '', position = '', alt = ''] = m;
  const [from, to] = [ONE[ref] ?? ref, ONE[alt] ?? alt];
  return from === to ? null : `p.${from}${position}${to}`;
}

const SNV = /:g\.[0-9]+[ACGT]>[ACGTN]$/;

/**
 * The genomic HGVS of every variant `/search` gives for `symbol change` that changes `change` on
 * `proteinId`, sorted, in I3's order: genomic HGVS IDs only, normalized and without duplicates; single
 * nucleotide ones only when there are any; then only those whose HGVS p. on `proteinId` is `change`.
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
  const wanted = `${proteinId.replace(/\.[0-9]+$/, '')}:${threeLetter(change)}`;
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
  const unique = [...found.keys()];
  const single = unique.filter((h) => SNV.test(h));
  // Sorted, so the list doesn't depend on the order search returns.
  return (single.length > 0 ? single : unique).filter((h) => found.get(h) === true).sort();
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
  // I2: the reported transcript is the selected isoform's, which the change was searched on.
  const annotated = async (hgvsg: string, args: AnnotateArgs, checkNumbering: boolean): Promise<Annotation> => {
    const a = await ctx.annotate(hgvsg, args, checkNumbering);
    if (a.transcript.transcript_id?.replace(/\.[0-9]+$/, '') !== gene.transcriptId.replace(/\.[0-9]+$/, '')) {
      throw new GnError(
        'UPSTREAM_ERROR',
        `Upstream annotated ${hgvsg}, found by search for ${ctx.described}, on ${a.transcript.transcript_id ?? 'no transcript'}, not on ${gene.transcriptId}, the ${isoform} transcript, so the result is not reported.`,
      );
    }
    return a;
  };
  if (found.length === 1) {
    const hgvsg = found[0] ?? '';
    const a = await annotated(hgvsg, ctx.args, true);
    return { ...a, warnings: [`${searched}: ${hgvsg}.`, ...ctx.lead, ...a.warnings] };
  }
  // I4: variant-level enrichments are left out, so they aren't asked for.
  const includes = (ctx.args.include ?? []).filter((i) => !GENOMIC_LEVEL.includes(i));
  const rows = await Promise.all(found.map((h) => annotated(h, { ...ctx.args, include: includes, transcripts: 'selected' }, false)));
  const lead = [
    `${ctx.described} is caused by ${found.length} genomic variants on ${gene.transcriptId} (${build}): ${found.join(', ')}. ` +
      'Choose one and annotate it by its HGVS-g: only fields that all of them share are given here, and variant-level data (ClinVar, population frequency) is left out.',
    `${searched}.`,
    ...ctx.lead,
  ];
  if (ctx.args.transcripts === 'all') lead.push('transcripts "all" is not given for several candidates; annotate one candidate for it.');
  return disambiguation(rows, found, includes, lead);
}
