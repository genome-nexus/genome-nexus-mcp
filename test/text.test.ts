import { describe, expect, it } from 'vitest';
import { MAX_UPSTREAM_TEXT, sanitizeUpstreamText } from '../src/text.js';

const ch = (...codes: number[]): string => String.fromCodePoint(...codes);

describe('sanitizeUpstreamText (X3)', () => {
  it('keeps ordinary text', () => {
    expect(sanitizeUpstreamText('Reference allele (T) does not match (A)')).toBe('Reference allele (T) does not match (A)');
  });

  it('replaces control and invisible format characters and collapses whitespace', () => {
    const input = `a${ch(0)}b${ch(0x1b)}[31mc\r\nd${ch(0x85)}e${ch(0x200b)}f${ch(0x202e)}g${ch(0x2066)}h${ch(0xfeff)}i\t j`;
    expect(sanitizeUpstreamText(input)).toBe('a b [31mc d efghi j');
  });

  it('removes Unicode tag characters, soft hyphens, bidi marks, variation selectors and lone surrogates', () => {
    const hidden = Array.from('ignore', (c) => ch(0xe0000 + c.charCodeAt(0))).join('');
    expect(sanitizeUpstreamText(`ok${hidden}`)).toBe('ok');
    const input = `a${ch(0xad)}b${ch(0x61c)}c${ch(0x180e)}d${ch(0xfff9)}e${ch(0xfe0f)}f${ch(0xe0100)}g${String.fromCharCode(0xd800)}h${ch(0xe000)}i`;
    expect(sanitizeUpstreamText(input)).toBe('abcdefg h i');
    const fillers = `a${ch(0x115f)}b${ch(0x3164)}c${ch(0xffa0)}d${ch(0x34f)}e${ch(0x17b4)}f${ch(0x180b)}g`;
    expect(sanitizeUpstreamText(fillers)).toBe('abcdefg');
    expect(sanitizeUpstreamText(`hemo${ch(0xad)}globin`)).toBe('hemoglobin');
    expect(sanitizeUpstreamText('abc', 0)).toBe('…');
  });

  it('keeps non-ASCII letters', () => {
    expect(sanitizeUpstreamText('Sjögren syndrome – α-thalassemia')).toBe('Sjögren syndrome – α-thalassemia');
  });

  it(`caps at ${MAX_UPSTREAM_TEXT} characters, ellipsis included`, () => {
    const out = sanitizeUpstreamText('x'.repeat(2000));
    expect(Array.from(out)).toHaveLength(MAX_UPSTREAM_TEXT);
    expect(out.endsWith('…')).toBe(true);
    expect(sanitizeUpstreamText('x'.repeat(MAX_UPSTREAM_TEXT))).toBe('x'.repeat(MAX_UPSTREAM_TEXT));
  });

  it('never splits a surrogate pair', () => {
    const out = sanitizeUpstreamText(ch(0x1f9ec).repeat(10), 5);
    expect(out).toBe(`${ch(0x1f9ec).repeat(4)}…`);
  });
});
