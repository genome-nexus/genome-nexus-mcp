import { describe, expect, it } from 'vitest';
import { threeLetter } from '../src/resolve.js';
import { substitution } from '../src/search.js';

describe('threeLetter (I2)', () => {
  it.each([
    ['p.V600E', 'p.Val600Glu'],
    ['p.Arg273Cys', 'p.Arg273Cys'],
    ['p.R213*', 'p.Arg213*'],
    ['p.V600=', 'p.Val600='],
    ['p.G12fs*4', 'p.Gly12fs*4'],
    ['p.E746_A750del', 'p.Glu746_Ala750del'],
    ['p.L747_T751delinsP', 'p.Leu747_Thr751delinsPro'],
    ['p.*394L', 'p.*394Leu'],
    ['p.Ter394Leu', 'p.Ter394Leu'],
    ['p.(V600E)', 'p.(Val600Glu)'],
  ])('%s → %s', (one, three) => {
    expect(threeLetter(one)).toBe(three);
  });
});

describe('substitution (I3)', () => {
  it.each([
    ['p.Q61H', 'p.Q61H'],
    ['p.Gln61His', 'p.Q61H'],
    ['p.V600=', null],
    ['p.V600V', null],
    ['p.R213*', 'p.R213*'],
    ['p.Tyr220Ter', 'p.Y220*'],
    ['p.G12fs*4', null],
    ['p.E746_A750del', null],
  ])('%s → %s', (change, expected) => {
    expect(substitution(change)).toBe(expected);
  });
});
