// Reading untrusted upstream JSON: strings are sanitized and capped (X3); anything unexpected is null.
import { sanitizeUpstreamText } from './text.js';

export function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? sanitizeUpstreamText(value) : null;
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
