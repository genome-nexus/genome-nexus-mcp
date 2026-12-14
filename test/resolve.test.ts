import { describe, expect, it } from 'vitest';
import { threeLetter } from '../src/resolve.js';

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
