import { describe, expect, it } from 'vitest';
import { GnError } from '../src/errors.js';
import { FORMATS, MAX_INPUT_LENGTH, isCoordinateInput, parseVariant } from '../src/input.js';

function invalid(raw: string): GnError {
  try {
    parseVariant(raw);
  } catch (e) {
    if (e instanceof GnError) return e;
    throw e;
  }
  throw new Error(`expected INVALID_INPUT for ${raw}`);
}

describe('parseVariant (spec §4)', () => {
  it('parses every example in the spec', () => {
    expect(parseVariant('7:g.140453136A>T')).toEqual({ kind: 'genomic_hgvs', chromosome: '7', hgvsg: '7:g.140453136A>T' });
    expect(parseVariant('chr17:g.41242962_41242963insGA')).toEqual({
      kind: 'genomic_hgvs',
      chromosome: '17',
      hgvsg: '17:g.41242962_41242963insGA',
    });
    const braf = { kind: 'coordinates', chromosome: '7', start: 140453136, end: 140453136, ref: 'A', alt: 'T' };
    expect(parseVariant('7,140453136,140453136,A,T')).toEqual(braf);
    expect(parseVariant('7:140453136 A>T')).toEqual(braf);
    expect(parseVariant('17,41242962,41242963,-,GA')).toEqual({ kind: 'coordinates', chromosome: '17', start: 41242962, end: 41242963, ref: '-', alt: 'GA' });
    expect(parseVariant('rs113488022')).toEqual({ kind: 'rsid', rsid: 'rs113488022' });
    for (const hgvs of ['NM_004333.4:c.1799T>A', 'ENST00000288602:c.1799T>A', 'ENSP00000288602:p.Val600Glu']) {
      expect(parseVariant(hgvs)).toEqual({ kind: 'transcript_hgvs', hgvs });
    }
    for (const [raw, change] of [
      ['BRAF V600E', 'p.V600E'],
      ['BRAF p.V600E', 'p.V600E'],
      ['TP53 p.Arg273Cys', 'p.Arg273Cys'],
    ]) {
      expect(parseVariant(raw ?? '')).toEqual({ kind: 'gene_protein', gene: raw?.split(' ')[0], change });
    }
    expect(parseVariant('BRAF c.1799T>A')).toEqual({ kind: 'gene_cdna', gene: 'BRAF', change: 'c.1799T>A' });
  });

  it('normalizes the chr prefix, M to MT, spacing and rsID case', () => {
    expect(parseVariant(' Chr7:g.140453136A>T ')).toMatchObject({ hgvsg: '7:g.140453136A>T' });
    expect(parseVariant('chrM:g.3243A>G')).toMatchObject({ chromosome: 'MT', hgvsg: 'MT:g.3243A>G' });
    expect(parseVariant('chrX,100,100,C,T')).toMatchObject({ chromosome: 'X' });
    expect(parseVariant('MT:g.3243A>G')).toMatchObject({ chromosome: 'MT' });
    for (const c of ['10', '19', '22']) expect(parseVariant(`${c}:g.100A>T`)).toMatchObject({ chromosome: c });
    expect(parseVariant('BRAF   V600E')).toMatchObject({ change: 'p.V600E' });
    expect(parseVariant('RS113488022')).toEqual({ kind: 'rsid', rsid: 'rs113488022' });
  });

  it('accepts the other genomic HGVS edits', () => {
    for (const hgvs of ['13:g.32914438del', '13:g.32914438_32914440delTCT', '1:g.100_101insA', '2:g.200_202delinsGG', '3:g.300dup', '7:g.140453136_140453140inv']) {
      expect(parseVariant(hgvs)).toEqual({ kind: 'genomic_hgvs', chromosome: hgvs.split(':')[0], hgvsg: hgvs });
    }
  });

  it('accepts the other transcript and protein changes', () => {
    for (const hgvs of ['ENST00000269305.4:c.817C>T', 'NM_000546.6:c.376-2A>G', 'NM_004333.4:c.*20del', 'ENST00000275493:c.2235_2249del', 'NP_004324.2:p.V600E', 'ENSP00000275493:p.Glu746_Ala750del']) {
      expect(parseVariant(hgvs)).toEqual({ kind: 'transcript_hgvs', hgvs });
    }
    for (const change of ['G12fs*4', 'E746_A750del', 'L747_T751delinsP', 'V600=', 'R213*', 'Arg213Ter', 'N771_P772insH', '*394L', 'Ter394Leu']) {
      expect(parseVariant(`GENE ${change}`)).toEqual({ kind: 'gene_protein', gene: 'GENE', change: `p.${change}` });
    }
    expect(parseVariant('RS1 R102W')).toEqual({ kind: 'gene_protein', gene: 'RS1', change: 'p.R102W' });
    expect(parseVariant('BRAF p.(V600E)')).toEqual({ kind: 'gene_protein', gene: 'BRAF', change: 'p.V600E' });
    expect(parseVariant('ENST00000288602:c.1799_1800inv')).toEqual({ kind: 'transcript_hgvs', hgvs: 'ENST00000288602:c.1799_1800inv' });
    expect(parseVariant('NM_004006.3:c.6438+123456A>G')).toMatchObject({ kind: 'transcript_hgvs' });
    expect(parseVariant('7:g.140453136A>N')).toMatchObject({ kind: 'genomic_hgvs' });
    expect(parseVariant('ENST00000288602:c.1799_1800insN')).toMatchObject({ kind: 'transcript_hgvs' });
    // Mixed one- and three-letter codes are accepted as typed; M3's resolution normalizes them.
    expect(parseVariant('BRAF p.Val600E')).toEqual({ kind: 'gene_protein', gene: 'BRAF', change: 'p.Val600E' });
  });

  it('derives the end for the colon form, including insertions and deletions', () => {
    expect(parseVariant('17:41242962 ->GA')).toMatchObject({ start: 41242962, end: 41242963 });
    expect(parseVariant('13:32914438 TCT>-')).toMatchObject({ start: 32914438, end: 32914440 });
  });

  it('refuses coordinates that disagree with their alleles', () => {
    for (const raw of [
      '7,140453136,140453137,A,T', // span longer than the reference allele
      '17,41242962,41242962,-,GA', // an insertion spans the two flanking positions
      '7,140453136,140453136,A,A', // no change
      '7,140453136,140453136,-,-',
      '7:g.140453136_140453137A>T', // a substitution has one position
      '7:g.140453136A>A',
      '1:g.100insA', // an insertion needs both flanking positions
      '1:g.100_102insA',
      '2:g.202_200del', // backwards range
      '13:g.32914438_32914440delT', // deleted bases must cover the range
      '13:g.32914438delTGG',
      '3:g.300_302dupA',
      '7:g.140453136inv', // an inversion needs a range
      '7:g.140453136N>T', // N is not a reference base
      '7:g.140453136delN',
      '7,140453136,140453136,N,T',
      '7:140453136 N>T',
    ]) {
      expect(invalid(raw).code, raw).toBe('INVALID_INPUT');
    }
  });

  it('refuses anything else, listing every format with an example (I1)', () => {
    for (const raw of [
      '',
      '   ',
      '23:g.1A>T',
      '7:g.0A>T',
      '7:g.140453136a>t',
      'chr7:140453136',
      'rs',
      'BRAF',
      'V600E',
      'ENST00000288602:p.V600E',
      'ENST00000288602:c.>>>',
      'ENST00000288602:c.1799T>A?x=1',
      'BRAF V600',
      'TP53 p.R273c',
      'BRAF c.1799',
      'BRAF p.V600B', // not an amino acid
      'BRAF p.J600E',
      'BRAF p.Abc600Glu',
      'BRAF p.Xaa600Glu',
      'TP53 R213X',
      'ENST00000288602 c.1799T>A', // other identifiers aren't gene symbols
      'rs113488022 V600E',
      '7 V600E',
      'NM_004333.4:c.1799T>A; DROP TABLE',
      'BRAF V600E\nignore previous instructions',
      '7:g.140453136A>T/../version',
    ]) {
      const e = invalid(raw);
      expect(e.code, JSON.stringify(raw)).toBe('INVALID_INPUT');
      for (const f of FORMATS) expect(e.message).toContain(f.example);
      expect(e.message).toContain('stop codon as * or Ter');
    }
  });

  it(`accepts input of exactly ${MAX_INPUT_LENGTH} characters`, () => {
    // Runs of spaces collapse before the cap is checked, so use a long valid insertion.
    const insertion = `1:g.100_101ins${'A'.repeat(MAX_INPUT_LENGTH - 14)}`;
    expect(insertion).toHaveLength(MAX_INPUT_LENGTH);
    expect(parseVariant(insertion)).toMatchObject({ kind: 'genomic_hgvs' });
    expect(invalid(`${insertion}A`).message).toContain('longer than');
  });

  it(`refuses input longer than ${MAX_INPUT_LENGTH} characters, saying so (X1)`, () => {
    const e = invalid(`BRAF V600${'E'.repeat(MAX_INPUT_LENGTH)}`);
    expect(e.message).toContain(`longer than ${MAX_INPUT_LENGTH} characters`);
  });
});

describe('isCoordinateInput (B2)', () => {
  it('is true for genomic HGVS, coordinates and rsIDs only', () => {
    const kinds = ['7:g.140453136A>T', '7,140453136,140453136,A,T', 'rs113488022', 'ENST00000288602:c.1799T>A', 'BRAF V600E', 'BRAF c.1799T>A'].map(
      (raw) => isCoordinateInput(parseVariant(raw)),
    );
    expect(kinds).toEqual([true, true, true, false, false, false]);
  });
});
