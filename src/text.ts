// Free text taken from upstream is capped and stripped of control characters before it reaches the agent (X3).

export const MAX_UPSTREAM_TEXT = 500;

// Characters that are invisible or can hide or reorder text: control (Cc), format (Cf: zero-width,
// bidi controls, soft hyphen, Unicode tag characters used to smuggle hidden text), surrogate (Cs),
// private-use (Co), unassigned (Cn) and default-ignorable characters (which include every variation
// selector, Hangul fillers and the combining grapheme joiner). Format and default-ignorable characters
// are deleted, so 'hemo<soft hyphen>globin' stays one word; the rest become a space.
const DELETE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const SPACE = /[\p{Cc}\p{Cs}\p{Co}\p{Cn}]/gu;

/** Removes control characters, collapses whitespace and caps the length at `max` characters, ellipsis included. */
export function sanitizeUpstreamText(text: string, max: number = MAX_UPSTREAM_TEXT): string {
  const clean = text.replace(DELETE, '').replace(SPACE, ' ').replace(/\s+/g, ' ').trim();
  const cap = Math.max(1, Math.floor(max));
  const chars = Array.from(clean);
  return chars.length <= cap ? clean : `${chars.slice(0, cap - 1).join('')}…`;
}
