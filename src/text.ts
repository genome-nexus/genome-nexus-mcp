// Free text taken from upstream is capped and stripped of control characters before it reaches the agent (X3).

export const MAX_UPSTREAM_TEXT = 500;

// Characters that are invisible or can hide or reorder text: control (Cc), format (Cf: zero-width,
// bidi controls, soft hyphen, Unicode tag characters used to smuggle hidden text), surrogate (Cs),
// private-use (Co) and unassigned (Cn), plus variation selectors. Each becomes a space.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;

/** Removes control characters, collapses whitespace and caps the length at `max` characters, ellipsis included. */
export function sanitizeUpstreamText(text: string, max: number = MAX_UPSTREAM_TEXT): string {
  const clean = text.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, max - 1).join('')}…`;
}
