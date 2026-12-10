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
const BASES = '[ACGTN]+';
const GENOMIC = new RegExp(
  String.raw`^${CHROM}:g\.${POS}(?:_${POS})?(?:([ACGTN])>([ACGTN])|(del(?:${BASES})?|dup(?:${BASES})?|ins${BASES}|delins${BASES}))$`,
);
const ALLELE = String.raw`([ACGTN]+|-)`;
const COMMA = new RegExp(String.raw`^${CHROM},${POS},${POS},${ALLELE},${ALLELE}$`);
const COLON = new RegExp(String.raw`^${CHROM}:${POS} ${ALLELE}>${ALLELE}$`);
const RSID = /^rs([1-9][0-9]{0,11})$/i;
const VERSION = String.raw`(?:\.[1-9][0-9]{0,3})?`;
const CHANGE = String.raw`[A-Za-z0-9_>+\-*=()?]+`;
const TRANSCRIPT = new RegExp(
  String.raw`^(?:(?:ENST[0-9]{11}|NM_[0-9]{6,9})${VERSION}:c\.|(?:ENSP[0-9]{11}|NP_[0-9]{6,9})${VERSION}:p\.)${CHANGE}$`,
);
const GENE = String.raw`([A-Za-z0-9][A-Za-z0-9-]{0,19})`;
// One- or three-letter amino acid, position, then the change (V600E, Arg273Cys, G12fs*4, E746_A750del).
const GENE_PROTEIN = new RegExp(String.raw`^${GENE} +(?:p\.)?([A-Z](?:[a-z]{2})?[1-9][0-9]{0,4}[A-Za-z0-9_*=]*)$`);
const GENE_CDNA = new RegExp(String.raw`^${GENE} +(c\.[0-9*+\-_]+${CHANGE})$`);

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
    // A>T needs one position; an insertion needs the two flanking ones; any range runs forwards.
    if (ref !== undefined && (end !== undefined || ref === alt)) return undefined;
    if (edit?.startsWith('ins') && (end === undefined || Number(end) !== Number(start) + 1)) return undefined;
    if (end !== undefined && Number(end) <= Number(start)) return undefined;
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
  if (m) return { kind: 'gene_protein', gene: m[1] ?? '', change: `p.${m[2] ?? ''}` };
  return undefined;
}

/**
 * Upstream's convention (F22): an insertion has ref `-` and spans the two flanking positions; any
 * other change spans its reference bases.
 */
function coordinates(chrom: string | undefined, start: number, end: number, ref: string | undefined, alt: string | undefined): VariantInput | undefined {
  if (chrom === undefined || ref === undefined || alt === undefined || ref === alt) return undefined;
  if (ref === '-' ? end !== start + 1 : end !== start + ref.length - 1) return undefined;
  return { kind: 'coordinates', chromosome: chromosome(chrom), start, end, ref, alt };
}

function invalid(reason?: string): GnError {
  const formats = FORMATS.map((f) => `${f.format} (e.g. ${f.example})`).join('; ');
  return new GnError('INVALID_INPUT', `${reason ? `${reason} ` : ''}Give one variant in one of these formats: ${formats}.`);
}
