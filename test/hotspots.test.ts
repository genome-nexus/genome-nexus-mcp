import { describe, expect, it } from 'vitest';
import { compared, matches, type Compared, type VariantFacts } from '../src/hotspots.js';

// Summaries shaped as upstream gives them (fields checked live on 2026-12-14, #67).
const summary = (fields: Record<string, unknown>) => ({ transcriptId: 'ENST1', ...fields });
const hit = (residue: string, type: string) => ({ residue, type });
const SNV: VariantFacts = { variantType: 'SNP', ref: 'A', alt: 'T' };
const of = (fields: Record<string, unknown>, facts: VariantFacts = SNV): Compared => {
  const v = compared(summary(fields), 'selected', facts);
  if (v === null) throw new Error('expected a comparable variant');
  return v;
};

describe('A5: the variant as the cross-check compares it', () => {
  it('reads a missense change from its protein position and reference amino acid', () => {
    const v = of({ hgvspShort: 'p.V600E', proteinPosition: { start: 600, end: 600 }, aminoAcidRef: 'V', aminoAcidAlt: 'E', consequenceTerms: 'missense_variant', variantClassification: 'Missense_Mutation' });
    expect(v).toMatchObject({ start: 600, end: 600, ref: 'V', alt: 'E', label: 'p.V600E' });
    expect([...v.kinds]).toEqual(['missense']);
  });

  it('counts every consequence term: a synonymous change in a splice region is a splice change (TP53 c.672G>A)', () => {
    const v = of({ hgvspShort: 'p.E224=', proteinPosition: { start: 224, end: 224 }, aminoAcidRef: 'E', consequenceTerms: 'splice_region_variant,synonymous_variant', variantClassification: 'Splice_Region' });
    expect([...v.kinds]).toEqual(['splice']);
  });

  it('takes a splice change or a duplication range from its protein change, as upstream does', () => {
    expect(of({ hgvspShort: 'p.X224_splice', proteinPosition: { start: 224, end: 224 }, consequenceTerms: 'splice_donor_variant' })).toMatchObject({ start: 224, end: 224, ref: null });
    const dup = of({ hgvspShort: 'p.A767_V769dup', proteinPosition: { start: 767, end: 769 }, aminoAcidRef: 'A', aminoAcidAlt: 'AAPV', consequenceTerms: 'inframe_insertion' }, { variantType: 'INS', ref: '-', alt: 'GCCAGCGTG' });
    expect(dup).toMatchObject({ start: 767, end: 769, ref: null });
  });

  it('gives an insertion the range upstream reports', () => {
    expect(of({ hgvspShort: 'p.D770_N771insG', proteinPosition: { start: 770, end: 771 }, aminoAcidRef: '-', consequenceTerms: 'inframe_insertion' }, { variantType: 'INS', ref: '-', alt: 'GGT' })).toMatchObject({ start: 770, end: 771, ref: null });
  });

  it("classifies a protein-altering term by variant type and frame, counting '-' as empty, as upstream does", () => {
    // EGFR c.2311_2312insGGT (p.N771delinsRY) and c.2237_2255delinsT (p.E746_S752delinsV), recorded upstream as in-frame.
    const ins = of({ hgvspShort: 'p.N771delinsRY', proteinPosition: { start: 771, end: 771 }, aminoAcidRef: 'N', aminoAcidAlt: 'RY', consequenceTerms: 'protein_altering_variant' }, { variantType: 'INS', ref: '-', alt: 'GGT' });
    expect([...ins.kinds]).toEqual(['inframe']);
    const del = of({ hgvspShort: 'p.E746_S752delinsV', proteinPosition: { start: 746, end: 752 }, consequenceTerms: 'protein_altering_variant' }, { variantType: 'DEL', ref: 'AATTAAGAGAAGCAACATC', alt: 'T' });
    expect([...del.kinds]).toEqual(['inframe']);
    const frameshift = { hgvspShort: 'p.E746fs', proteinPosition: { start: 746, end: 746 }, consequenceTerms: 'protein_altering_variant' };
    expect(compared(summary(frameshift), 'selected', { variantType: 'DEL', ref: 'AA', alt: '-' })).toBeNull();
    expect([...of({ ...frameshift, hgvspShort: 'p.E746K' }, { variantType: 'DNP', ref: 'GA', alt: 'AG' }).kinds]).toEqual(['missense']);
  });

  it('counts only splice terms when upstream gives no variant type', () => {
    const fields = { proteinPosition: { start: 1010, end: 1010 }, consequenceTerms: 'missense_variant,splice_region_variant' };
    expect([...of(fields, { variantType: null, ref: null, alt: null }).kinds]).toEqual(['splice']);
  });

  it('has nothing to compare for a synonymous, nonsense or frameshift change, or one with no protein position', () => {
    for (const fields of [
      { hgvspShort: 'p.V600=', proteinPosition: { start: 600, end: 600 }, consequenceTerms: 'synonymous_variant', variantClassification: 'Silent' },
      { hgvspShort: 'p.Y220*', proteinPosition: { start: 220, end: 220 }, consequenceTerms: 'stop_gained', variantClassification: 'Nonsense_Mutation' },
      { hgvspShort: 'p.R249Gfs*96', proteinPosition: { start: 248, end: 248 }, aminoAcidRef: 'R', consequenceTerms: 'frameshift_variant', variantClassification: 'Frame_Shift_Del' },
      { consequenceTerms: 'missense_variant' },
    ]) {
      expect(compared(summary(fields), 'selected', SNV)).toBeNull();
    }
  });
});

describe('A5: matching a hotspot record', () => {
  const v600e = of({ hgvspShort: 'p.V600E', proteinPosition: { start: 600, end: 600 }, aminoAcidRef: 'V', aminoAcidAlt: 'E', consequenceTerms: 'missense_variant' });

  it('matches a missense change to single-residue and 3D hotspots at its position with its reference amino acid', () => {
    expect(matches(v600e, hit('V600', 'single residue'))).toBe(true);
    expect(matches(v600e, hit('V600', '3d'))).toBe(true);
    expect(matches(v600e, hit('A600', 'single residue'))).toBe(false);
    expect(matches(v600e, hit('V601', 'single residue'))).toBe(false);
    expect(matches(v600e, hit('X600', 'splice site'))).toBe(false);
    expect(matches(v600e, hit('592-604', 'in-frame indel'))).toBe(false);
  });

  it('matches a missense change in a splice region to both kinds (MET p.D1010N)', () => {
    const v = of({ hgvspShort: 'p.D1010N', proteinPosition: { start: 1010, end: 1010 }, aminoAcidRef: 'D', aminoAcidAlt: 'N', consequenceTerms: 'missense_variant,splice_region_variant' });
    expect(matches(v, hit('D1010', 'single residue'))).toBe(true);
    expect(matches(v, hit('X1010', 'splice site'))).toBe(true);
  });

  it('matches a synonymous change in a splice region only to a splice-site hotspot (TP53 c.672G>A)', () => {
    const v = of({ hgvspShort: 'p.E224=', proteinPosition: { start: 224, end: 224 }, aminoAcidRef: 'E', consequenceTerms: 'splice_region_variant,synonymous_variant' });
    expect(matches(v, hit('X224', 'splice site'))).toBe(true);
    expect(matches(v, hit('E224', 'single residue'))).toBe(false);
  });

  it('matches in-frame changes to an overlapping in-frame range, and not to single residues inside it', () => {
    const del = of({ hgvspShort: 'p.E746_A750del', proteinPosition: { start: 746, end: 750 }, aminoAcidRef: 'ELREA', consequenceTerms: 'inframe_deletion' });
    expect(matches(del, hit('745-759', 'in-frame indel'))).toBe(true);
    expect(matches(del, hit('760-770', 'in-frame indel'))).toBe(false);
    expect(matches(del, hit('L747', 'single residue'))).toBe(false);
    const ins = of({ hgvspShort: 'p.D770_N771insG', proteinPosition: { start: 770, end: 771 }, aminoAcidRef: '-', consequenceTerms: 'inframe_insertion' });
    expect(matches(ins, hit('764-774', 'in-frame indel'))).toBe(true);
  });

  it('checks the reference amino acid at each position of a multi-residue missense change (KRAS p.G12_G13delinsDC)', () => {
    const v = of({ hgvspShort: 'p.G12_G13delinsDC', proteinPosition: { start: 12, end: 13 }, aminoAcidRef: 'GG', aminoAcidAlt: 'DC', consequenceTerms: 'missense_variant' }, { variantType: 'MNP', ref: 'GGTG', alt: 'ATTG' });
    expect(matches(v, hit('G12', 'single residue'))).toBe(true);
    expect(matches(v, hit('G13', '3d'))).toBe(true);
    expect(matches(v, hit('A13', 'single residue'))).toBe(false);
  });

  it('matches a nonsense change in a splice region to a splice-site hotspot (TP53 p.E224*)', () => {
    const v = of({ hgvspShort: 'p.E224*', proteinPosition: { start: 224, end: 224 }, aminoAcidRef: 'E', aminoAcidAlt: '*', consequenceTerms: 'stop_gained,splice_region_variant' });
    expect(matches(v, hit('X224', 'splice site'))).toBe(true);
    expect(matches(v, hit('E224', 'single residue'))).toBe(false);
  });

  it('does not match a residue a multi-base change keeps (GRCh38 mskcc p.K601E, VK to VE)', () => {
    const v = of({ hgvspShort: 'p.K601E', proteinPosition: { start: 600, end: 601 }, aminoAcidRef: 'VK', aminoAcidAlt: 'VE', consequenceTerms: 'missense_variant' }, { variantType: 'DNP', ref: 'TC', alt: 'CT' });
    expect(matches(v, hit('K601', 'single residue'))).toBe(true);
    expect(matches(v, hit('V600', 'single residue'))).toBe(false);
  });

  it('matches no record of a type A5 does not name', () => {
    expect(matches(v600e, hit('V600', 'some new type'))).toBe(false);
  });
});
