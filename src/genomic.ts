// Transcript-based input: a transcript HGVS, or a gene and change resolved on a transcript (I2). Upstream
// gives no HGVS-g for it (F16), so for an SNV the server builds one from the response's location and
// verifies it by annotating it (I5). On GRCh38 upstream can give the alleles of a minus-strand gene on the
// transcript strand (F18, genome-nexus/genome-nexus#898), so a mismatch is retried with both complemented.
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build } from './config.js';
import { GnError } from './errors.js';
import { num, record, text } from './fields.js';
import { upstreamFields, type Include } from './enrich.js';
import { parseVariant } from './input.js';

export const REF_MISMATCH = /Reference allele extracted from .* does not match/i;
// On the transcript route a mismatch is in the reference amino acid as well as the reference base.
export const TRANSCRIPT_MISMATCH = /Sequence translated from reference .* does not match input sequence|Reference allele extracted from .* does not match/i;
const COMPLEMENT: Readonly<Record<string, string>> = { A: 'T', C: 'G', G: 'C', T: 'A' };

export interface Snv {
  readonly chromosome: string;
  readonly start: number;
  readonly ref: string;
  readonly alt: string;
}

/** I5a: the location as a single-nucleotide change, or null when it isn't one (or isn't in §4's format). */
export function snvOf(location: Record<string, unknown>): Snv | null {
  const chromosome = text(location['chromosome']);
  const start = num(location['start']);
  const ref = text(location['referenceAllele']);
  const alt = text(location['variantAllele']);
  if (chromosome === null || start === null || num(location['end']) !== start || ref === null || alt === null) return null;
  if (COMPLEMENT[ref] === undefined || COMPLEMENT[alt] === undefined) return null;
  try {
    return parseVariant(hgvs({ chromosome, start, ref, alt })).kind === 'genomic_hgvs' ? { chromosome, start, ref, alt } : null;
  } catch {
    return null;
  }
}

const hgvs = (s: Snv) => `${s.chromosome}:g.${s.start}${s.ref}>${s.alt}`;

/** A chromosome and start in §4's format, whatever the alleles. */
function usable(location: Record<string, unknown>): boolean {
  const chromosome = text(location['chromosome']);
  const start = num(location['start']);
  if (chromosome === null || start === null) return false;
  try {
    return parseVariant(hgvs({ chromosome, start, ref: 'A', alt: 'C' })).kind === 'genomic_hgvs';
  } catch {
    return false;
  }
}

export interface Verified {
  readonly hgvsg: string;
  /** The genomic annotation, for the variant-level fields (decided in session). */
  readonly body: Record<string, unknown>;
  /** The warning that the alleles were complemented, or null. */
  readonly note: string | null;
}

/** I5: annotate the SNV's HGVS-g; on a reference mismatch, once more with both alleles complemented. */
export async function verifySnv(
  client: GenomeNexusClient,
  build: Build,
  snv: Snv,
  query: Readonly<Record<string, string>>,
  described: string,
  /** The transcript route's protein change, which the genomic call must reproduce. */
  expected: string | null,
  deadline: Deadline,
): Promise<Verified> {
  const at = `${snv.chromosome}:${snv.start} ${snv.ref}>${snv.alt}`;
  const annotate = async (s: Snv) => {
    const body = record(await client.request(build, { path: path`/annotation/${hgvs(s)}`, query }, deadline));
    const change = text(record(record(body['annotation_summary'])['transcriptConsequenceSummary'])['hgvspShort']);
    if (body['successfully_annotated'] === true && expected !== null && change !== expected) {
      throw new GnError(
        'UPSTREAM_ERROR',
        `Genome Nexus (${build}) placed ${described} (${expected}) at ${at}, but ${hgvs(s)} annotates as ${change ?? 'no protein change'}, so the genomic variant is unknown.`,
      );
    }
    return { hgvsg: hgvs(s), body };
  };
  const first = await annotate(snv);
  if (first.body['successfully_annotated'] === true) return { ...first, note: null };
  const message = text(first.body['errorMessage']);
  if (message === null || !REF_MISMATCH.test(message)) {
    throw new GnError(
      'UPSTREAM_ERROR',
      `Genome Nexus (${build}) placed ${described} at ${at}, but annotating ${first.hgvsg} to verify it failed.`,
      message === null ? {} : { upstreamText: message },
    );
  }
  const second = await annotate({ ...snv, ref: COMPLEMENT[snv.ref] ?? snv.ref, alt: COMPLEMENT[snv.alt] ?? snv.alt });
  if (second.body['successfully_annotated'] === true) {
    const note =
      `Upstream gave the alleles of ${described} on the transcript strand (genome-nexus/genome-nexus#898): ${first.hgvsg} doesn't match ` +
      `${build}'s reference, so both alleles were complemented, and ${second.hgvsg} is reported.`;
    return { ...second, note };
  }
  const last = text(second.body['errorMessage']);
  throw new GnError(
    'UPSTREAM_ERROR',
    `Genome Nexus (${build}) placed ${described} at ${at}, but neither ${first.hgvsg} nor ${second.hgvsg}, with both alleles complemented, could be annotated, so its genomic alleles are unknown.`,
    last === null ? {} : { upstreamText: last },
  );
}

// The blocks a genomic call gives for the variant itself; the transcript route sends no my_variant_info.
const GENOMIC_BLOCKS: readonly string[] = ['clinvar', 'my_variant_info'];

export interface TranscriptVariant {
  /** The verified HGVS-g, or null for a change that isn't an SNV (I5a). */
  readonly hgvsg: string | null;
  readonly location: Record<string, unknown>;
  /** The response, with the genomic call's ClinVar and population frequency blocks in place of the transcript route's. */
  readonly body: Record<string, unknown>;
  /** I5a on GRCh38: ref and alt are left out. */
  readonly allelesUnsure: boolean;
  /** ClinVar is unavailable: upstream looked it up by alleles that may be on the transcript strand. */
  readonly clinvarUnsure: boolean;
  readonly warnings: readonly string[];
}

/** I5, I5a: the variant-level fields of a transcript-based annotation (decided in session: from the verified genomic call). */
export async function transcriptVariant(
  client: GenomeNexusClient,
  build: Build,
  body: Record<string, unknown>,
  includes: readonly Include[],
  isoform: string,
  described: string,
  deadline: Deadline,
): Promise<TranscriptVariant> {
  const location = record(record(body['annotation_summary'])['genomicLocation']);
  const snv = usable(location) ? snvOf(location) : null;
  if (snv === null) {
    // F18: upstream then reports strand -1 (recorded: BRAF, TP53), and 1 with genomic alleles (PIK3CA), and looks ClinVar up by them (A3, A4).
    const allelesUnsure = build === 'GRCh38';
    const clinvarUnsure = allelesUnsure && body['strand'] !== 1 && includes.includes('clinvar');
    const note =
      (usable(location)
        ? `${described} isn't a single-nucleotide change, so it is annotated as given and no genomic HGVS is built for it; the location is upstream's.`
        : `Upstream gave no location in the chromosome and position format for ${described}, so no genomic HGVS is built for it.`) +
      (allelesUnsure
        ? ' On GRCh38 upstream may give its alleles on the transcript strand (genome-nexus/genome-nexus#898), so ref and alt are left out' +
          (clinvarUnsure ? ', and ClinVar, which upstream looks up by them, is unavailable.' : '.')
        : '');
    return { hgvsg: null, location, body, allelesUnsure, clinvarUnsure, warnings: [note] };
  }
  const fields = upstreamFields(includes.filter((i) => i === 'clinvar' || i === 'population_frequency'));
  const expected = text(record(record(body['annotation_summary'])['transcriptConsequenceSummary'])['hgvspShort']);
  const verified = await verifySnv(client, build, snv, { isoformOverrideSource: isoform, fields }, described, expected, deadline);
  const keep = (from: Record<string, unknown>, genomic: boolean) => Object.entries(from).filter(([k]) => GENOMIC_BLOCKS.includes(k) === genomic);
  return {
    hgvsg: verified.hgvsg,
    location: record(record(verified.body['annotation_summary'])['genomicLocation']),
    body: Object.fromEntries([...keep(body, false), ...keep(verified.body, true)]),
    allelesUnsure: false,
    clinvarUnsure: false,
    warnings: verified.note === null ? [] : [verified.note],
  };
}

/** The transcript or protein ID a transcript HGVS is given on. */
const idOf = (hgvs: string) => hgvs.slice(0, hgvs.indexOf(':'));
const unversioned = (id: string) => id.replace(/\.\d+$/, '');

/** E7 for a transcript HGVS: I8's missing RefSeq version, I7's unknown Ensembl transcript, a reference mismatch, else upstream's message quoted. */
export async function transcriptError(
  client: GenomeNexusClient,
  build: Build,
  input: string,
  query: Readonly<Record<string, string>>,
  message: string | null,
  deadline: Deadline,
): Promise<GnError> {
  const upstream = message === null ? {} : { upstreamText: message };
  const id = idOf(input);
  const bare = unversioned(id);
  if (/^N[MP]_/.test(id) && id !== bare && message?.includes(`Could not get a Transcript object for '${id}'`) === true) {
    // I8: the same message means an unknown ID, so the ID is tried without its version (F16).
    const without = `${bare}${input.slice(id.length)}`;
    // A failed retry leaves upstream's first message to be quoted below, unless the call's time is up (E5b).
    const retry = await client.request(build, { path: path`/annotation/${without}`, query: { ...query, fields: 'annotation_summary' } }, deadline).then(
      (r) => record(r),
      (err: unknown) => {
        if (deadline.signal.aborted) throw err;
        return null;
      },
    );
    const retryMessage = text(retry?.['errorMessage']) ?? '';
    if (retry !== null && (retry['successfully_annotated'] === true || !retryMessage.includes(`Could not get a Transcript object for '${bare}'`))) {
      return new GnError(
        'NOT_FOUND',
        `Genome Nexus on ${build} doesn't have version ${id.slice(bare.length + 1)} of ${bare}, though it has ${bare}. Give ${bare} without a version, or the version ${build} uses.`,
        upstream,
      );
    }
  }
  if (message?.includes('Could not uniquely determine nucleotide change') === true) {
    return new GnError(
      'NOT_FOUND',
      `More than one nucleotide change may cause ${input}, so upstream can't annotate it as one variant. Give the gene symbol with the protein change, or one variant as genomic HGVS.`,
      upstream,
    );
  }
  // "(-)" is upstream's answer for a position it can't read (e.g. intronic c.-29+1), whatever base is given: not a mismatch.
  if (message !== null && TRANSCRIPT_MISMATCH.test(message) && !message.includes('extracted from response (-)')) {
    return new GnError('REF_MISMATCH', `${input} doesn't match the reference sequence of ${id} on ${build}. Check the change and the transcript.`, upstream);
  }
  // I7: only /ensembl/transcript/{id}'s empty 200 body says an Ensembl transcript is unknown (F23, F24); upstream's
  // message only prompts the lookup. The lookup answers every versioned ID that way, so it gets the ID without one.
  // It reads transcript IDs only, so a protein ID is left to upstream's message. Its failures fail the call (E5–E6).
  // Upstream adds the same words to other errors (a reference mismatch, an unmappable position), so those come first.
  let known = '';
  if (/^ENST/.test(id) && message !== null && [id, bare].some((t) => message.includes(`Could not get a Transcript object for '${t}'`))) {
    const found = await client.request(build, { path: path`/ensembl/transcript/${bare}`, allowEmpty: true }, deadline).catch((err: unknown) => {
      // The lookup's own failure, still quoting the annotation's message when it has no upstream text of its own (X4).
      if (err instanceof GnError && err.details.upstreamText === undefined && message !== '') throw new GnError(err.code, err.message, { ...err.details, upstreamText: message });
      throw err;
    });
    const versioned = id !== bare;
    if (found === null) {
      const lookedUp = versioned
        ? ` It was looked up as ${bare}, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown.`
        : '';
      return new GnError('NOT_FOUND', `Transcript ${id} is not known to Genome Nexus on ${build}.${lookedUp} Check the transcript ID and the build.`, upstream);
    }
    known = ` Genome Nexus on ${build} has ${bare}${versioned ? ' (looked up without its version)' : ''}, though upstream's annotation couldn't use it.`;
  }
  return new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) could not annotate ${input}. Check the variant, the transcript and the build.${known}`, upstream);
}

/**
 * The warning when upstream reports the change on another transcript than the one it was given on (it selects by
 * isoform source): for ENST and NM input by ID, for ENSP and NP input by protein position, the response having no protein ID.
 */
export function otherTranscript(input: string, transcriptId: string | null, refSeq: string | null, hgvsp: string | null, isoform: string): string[] {
  const bare = unversioned(idOf(input));
  if (transcriptId === null) return [];
  const position = (change: string | null) => /[0-9]+/.exec(change ?? '')?.[0] ?? null;
  if (/^(?:ENSP|NP_)/.test(bare)) {
    const given = input.slice(input.indexOf(':') + 1);
    if (hgvsp === null || position(given) === position(hgvsp)) return [];
    return [
      `The change was given on ${bare} as ${given}; upstream reports it on the ${isoform} transcript ${transcriptId} as ${hgvsp}, whose numbering differs. Give transcripts "all" for every transcript's row.`,
    ];
  }
  if ([transcriptId, refSeq].some((t) => t !== null && unversioned(t) === bare)) return [];
  return [
    `The change was given on ${bare}; upstream reports it on the ${isoform} transcript ${transcriptId}${refSeq === null ? '' : ` (${refSeq})`}, whose numbering can differ. Give transcripts "all" for every transcript's row.`,
  ];
}
