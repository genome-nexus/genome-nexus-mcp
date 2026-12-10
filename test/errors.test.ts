import { describe, expect, it } from 'vitest';
import { ERROR_CODES, GnError } from '../src/errors.js';

describe('GnError (E4)', () => {
  it('has exactly the eight codes of E4', () => {
    expect(ERROR_CODES).toEqual([
      'INVALID_INPUT',
      'REF_MISMATCH',
      'NOT_FOUND',
      'BUILD_UNAVAILABLE',
      'UPSTREAM_TIMEOUT',
      'UPSTREAM_ERROR',
      'UPSTREAM_NON_JSON',
      'RATE_LIMITED',
    ]);
  });

  it('stores upstream text apart from its own message', () => {
    const e = new GnError('UPSTREAM_ERROR', 'Upstream failed; try again later.', { upstreamText: 'boom', status: 500 });
    expect(e.message).toBe('Upstream failed; try again later.');
    expect(e.details).toEqual({ upstreamText: 'boom', status: 500 });
    expect(e).toBeInstanceOf(Error);
  });

  it('sanitizes upstream text (X3)', () => {
    const e = new GnError('UPSTREAM_ERROR', 'Upstream failed.', { upstreamText: `a${String.fromCodePoint(0)}b ${'x'.repeat(600)}` });
    expect(e.details.upstreamText?.startsWith('a b x')).toBe(true);
    expect(Array.from(e.details.upstreamText ?? '')).toHaveLength(500);
  });
});
