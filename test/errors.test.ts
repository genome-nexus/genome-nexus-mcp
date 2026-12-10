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

  it('keeps upstream text apart from its own message (X4)', () => {
    const e = new GnError('UPSTREAM_ERROR', 'Upstream failed; try again later.', { upstreamText: 'boom', status: 500 });
    expect(e.message).toBe('Upstream failed; try again later.');
    expect(e.details).toEqual({ upstreamText: 'boom', status: 500 });
    expect(e).toBeInstanceOf(Error);
  });
});
