// Variant input (spec §4): recognizes the six accepted formats, validates them before anything is
// sent upstream (X1), and normalizes coordinate input. An input that matches none of them is
// INVALID_INPUT listing the formats with one example each (I1).
import { GnError } from './errors.js';

/** The longest input accepted; real variants are far shorter, and nothing longer reaches upstream (X1). */
export const MAX_INPUT_LENGTH = 200;

export type VariantInput =
  | { readonly kind: 'genomic_hgvs'; readonly hgvsg: string; readonly chromosome: string }
  | {
      readonly kind: 'coordinates';
      readonly chromosome: string;
      readonly start: number;
      readonly end: number;
      readonly ref: string;
      readonly alt: string;
    }
  | { readonly kind: 'rsid'; readonly rsid: string }
  | { readonly kind: 'transcript_hgvs'; readonly hgvs: string }
  | { readonly kind: 'gene_protein'; readonly gene: string; readonly change: string }
  | { readonly kind: 'gene_cdna'; readonly gene: string; readonly change: string };

export const FORMATS: readonly { readonly format: string; readonly example: string }[] = [
  { format: 'genomic HGVS', example: '7:g.140453136A>T' },
  { format: 'chromosome, start, end, ref, alt', example: '7,140453136,140453136,A,T' },
  { format: 'dbSNP rsID', example: 'rs113488022' },
  { format: 'transcript HGVS', example: 'ENST00000288602:c.1799T>A' },
  { format: 'gene and protein change', example: 'BRAF V600E' },
  { format: 'gene and cDNA change', example: 'BRAF c.1799T>A' },
];

/** Genomic HGVS, chromosome/start/end/ref/alt and rsID need an explicit build (B2). */
export function isCoordinateInput(input: VariantInput): boolean {
  return input.kind === 'genomic_hgvs' || input.kind === 'coordinates' || input.kind === 'rsid';
}

const CHROM = String.raw`(?:chr|Chr|CHR)?([1-9]|1[0-9]|2[0-2]|X|Y|M|MT)`;
const POS = String.raw`([1-9][0-9]{0,8})`;
// Reference bases are ACGT only: upstream reads N in a reference as a mismatch. Alternate and
// inserted bases may be N.
const REF = '[ACGT]';
const ALT = '[ACGTN]';
const GENOMIC = new RegExp(
  String.raw`^${CHROM}:g\.${POS}(?:_${POS})?(?:(${REF})>(${ALT})|(del(?:${REF}+)?|dup(?:${REF}+)?|ins${ALT}+|delins${ALT}+|inv))$`,
);
const REF_ALLELE = String.raw`(${REF}+|-)`;
const ALT_ALLELE = String.raw`(${ALT}+|-)`;
const COMMA = new RegExp(String.raw`^${CHROM},${POS},${POS},${REF_ALLELE},${ALT_ALLELE}$`);
const COLON = new RegExp(String.raw`^${CHROM}:${POS} ${REF_ALLELE}>${ALT_ALLELE}$`);
const RSID = /^rs([1-9][0-9]{0,11})$/i;
const VERSION = String.raw`(?:\.[1-9][0-9]{0,3})?`;
// A cDNA change: a position or range (with intron offsets, 5' UTR `-` or 3' UTR `*`), then an edit.
const C_POS = String.raw`[-*]?[1-9][0-9]{0,5}(?:[+-][1-9][0-9]{0,5})?`;
const C_CHANGE = String.raw`c\.${C_POS}(?:_${C_POS})?(?:[ACGT]>[ACGTN]|del[ACGT]*|dup[ACGT]*|ins[ACGTN]+|delins[ACGTN]+|inv)`;
// A protein change: amino acid and position, an optional range end, then an edit (V600E, Arg273Cys,
// G12fs*4, E746_A750del, L747_T751delinsP, V600=, *394L). Only the 20 amino acids, and * or Ter
// for a stop: upstream refuses X, B, Xaa and the like.
const AA = String.raw`(?:Ala|Arg|Asn|Asp|Cys|Gln|Glu|Gly|His|Ile|Leu|Lys|Met|Phe|Pro|Ser|Thr|Trp|Tyr|Val|[ACDEFGHIKLMNPQRSTVWY])`;
const P_POS = String.raw`(?:${AA}|\*|Ter)[1-9][0-9]{0,4}`;
const P_EDIT = String.raw`(?:${AA}?fs(?:\*|Ter)?[0-9]{0,4}|delins${AA}+|ins${AA}+|del|dup|=|\*|Ter|${AA})`;
const P_CHANGE = String.raw`${P_POS}(?:_${P_POS})?${P_EDIT}`;
const TRANSCRIPT = new RegExp(
  String.raw`^(?:(?:ENST[0-9]{11}|NM_[0-9]{6,9})${VERSION}:${C_CHANGE}|(?:ENSP[0-9]{11}|NP_[0-9]{6,9})${VERSION}:p\.${P_CHANGE})$`,
);
// A symbol starts with a letter and isn't another identifier (ENST…, NM_…, rs…). Only lowercase
// rs is excluded: HGNC symbols are uppercase, and RS1 is a gene.
const GENE = String.raw`((?!ENS[TPG][0-9]|N[MP]_|rs[0-9])[A-Za-z][A-Za-z0-9-]{0,19})`;
/**
 * A gene symbol as upstream gives it, checked before it goes into a request (X1). Looser than GENE_SYMBOL:
 * upstream also gives clone-based names such as AC000111.3 (recorded, rs113993960). No slash, space or `&`.
 */
export const UPSTREAM_SYMBOL = /^[A-Za-z][A-Za-z0-9._-]{0,39}$/;
/**
 * Ensembl transcript and protein IDs as upstream gives them, checked before they go into a request (X1): the
 * prefix, digits and an optional version. Recorded IDs have 11 digits; the check is of shape, not length.
 */
export const UPSTREAM_TRANSCRIPT_ID = /^ENST[0-9]{1,20}(\.[0-9]+)?$/;
export const UPSTREAM_PROTEIN_ID = /^ENSP[0-9]{1,20}(\.[0-9]+)?$/;
/**
 * An Ensembl gene ID as upstream gives it, checked before it is reported (A16); it goes into no request. GRCh38's
 * canonical-gene gives "NaN" for LINC00473 (recorded, #132).
 */
export const UPSTREAM_GENE_ID = /^ENSG[0-9]{1,20}(\.[0-9]+)?$/;
/** An Entrez gene ID is all digits; in a gene tool's input, anything else is a symbol (X1 has checked the characters). */
export const ENTREZ_ID = /^[0-9]{1,10}$/;
/**
 * An Entrez gene ID as upstream gives it, or null when it isn't one, so that nothing else is reported as an ID (A1, A16, I6);
 * it goes into no request. Every recorded entrezGeneId is digits; this follows UPSTREAM_GENE_ID (#136).
 */
export function upstreamEntrezId(value: string | null): string | null {
  return value !== null && ENTREZ_ID.test(value) ? value : null;
}
/** A gene symbol on its own, as the gene tools take it (X1): the same symbols as in a gene and change. */
export const GENE_SYMBOL = new RegExp(String.raw`^${GENE}$`);
// The change may be in parentheses, as predicted changes are written: p.(V600E).
const GENE_PROTEIN = new RegExp(String.raw`^${GENE} +(?:p\.)?(?:\((${P_CHANGE})\)|(${P_CHANGE}))$`);
const GENE_CDNA = new RegExp(String.raw`^${GENE} +(${C_CHANGE})$`);

function chromosome(raw: string): string {
  return raw === 'M' ? 'MT' : raw;
}

/** Parses one variant, or throws `INVALID_INPUT` (I1). */
export function parseVariant(raw: string): VariantInput {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (text.length > 0 && text.length <= MAX_INPUT_LENGTH) {
    const parsed = parse(text);
    if (parsed) return parsed;
  }
  throw invalid(text.length > MAX_INPUT_LENGTH ? `The input is longer than ${MAX_INPUT_LENGTH} characters.` : undefined);
}

function parse(text: string): VariantInput | undefined {
  let m = GENOMIC.exec(text);
  if (m) {
    const [, chrom = '', start = '', end, ref, alt, edit] = m;
    // A>T needs one position; an insertion needs the two flanking ones; an inversion a range; any
    // range runs forwards.
    if (ref !== undefined && (end !== undefined || ref === alt)) return undefined;
    if (edit?.startsWith('ins') && (end === undefined || Number(end) !== Number(start) + 1)) return undefined;
    if (edit === 'inv' && end === undefined) return undefined;
    if (end !== undefined && Number(end) <= Number(start)) return undefined;
    // Bases given after del or dup must cover the range exactly.
    const bases = /^(?:del|dup)([ACGTN]+)$/.exec(edit ?? '')?.[1];
    if (bases !== undefined && bases.length !== Number(end ?? start) - Number(start) + 1) return undefined;
    const c = chromosome(chrom);
    return { kind: 'genomic_hgvs', chromosome: c, hgvsg: `${c}:g.${start}${end === undefined ? '' : `_${end}`}${ref ? `${ref}>${alt}` : edit}` };
  }
  m = COMMA.exec(text);
  if (m) return coordinates(m[1], Number(m[2]), Number(m[3]), m[4], m[5]);
  m = COLON.exec(text);
  if (m) {
    const ref = m[3] ?? '';
    const start = Number(m[2]);
    return coordinates(m[1], start, ref === '-' ? start + 1 : start + ref.length - 1, ref, m[4]);
  }
  m = RSID.exec(text);
  if (m) return { kind: 'rsid', rsid: `rs${m[1]}` };
  if (TRANSCRIPT.test(text)) return { kind: 'transcript_hgvs', hgvs: text };
  m = GENE_CDNA.exec(text);
  if (m) return { kind: 'gene_cdna', gene: m[1] ?? '', change: m[2] ?? '' };
  m = GENE_PROTEIN.exec(text);
  if (m) return { kind: 'gene_protein', gene: m[1] ?? '', change: `p.${m[2] ?? m[3] ?? ''}` };
  return undefined;
}

/**
 * Upstream's input convention: an insertion has ref `-` and spans the two flanking positions; any
 * other change spans its reference bases. Upstream's output for an insertion uses VEP's convention
 * (start after end), so rsID handling (I6, T3.3) can't reuse this check as is.
 */
function coordinates(chrom: string | undefined, start: number, end: number, ref: string | undefined, alt: string | undefined): VariantInput | undefined {
  if (chrom === undefined || ref === undefined || alt === undefined || ref === alt) return undefined;
  if (ref === '-' ? end !== start + 1 : end !== start + ref.length - 1) return undefined;
  return { kind: 'coordinates', chromosome: chromosome(chrom), start, end, ref, alt };
}

function invalid(reason?: string): GnError {
  const formats = FORMATS.map((f) => `${f.format} (e.g. ${f.example})`).join('; ');
  return new GnError(
    'INVALID_INPUT',
    `${reason ? `${reason} ` : ''}Give one variant in one of these formats: ${formats}. Write a stop codon as * or Ter, not X.`,
  );
}
