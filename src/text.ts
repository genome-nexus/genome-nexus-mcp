// Free text taken from upstream is capped and stripped of control characters before it reaches the agent (X3).

export const MAX_UPSTREAM_TEXT = 500;

// C0 and C1 control characters, DEL, and Unicode format characters that can hide text
// (zero-width, bidirectional overrides, BOM). Each becomes a space.
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0xfeff, 0xfeff],
];
const hex = (n: number): string => `\\u${n.toString(16).padStart(4, '0')}`;
const UNSAFE = new RegExp(`[${UNSAFE_RANGES.map(([a, b]) => `${hex(a)}-${hex(b)}`).join('')}]`, 'g');

/** Removes control characters, collapses whitespace and caps the length at `max` characters, ellipsis included. */
export function sanitizeUpstreamText(text: string, max: number = MAX_UPSTREAM_TEXT): string {
  const clean = text.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, max - 1).join('')}…`;
}
