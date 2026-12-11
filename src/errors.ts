// Error codes a tool call can return (spec E4), and the error type that carries them.
import { sanitizeUpstreamText } from './text.js';

export const ERROR_CODES = [
  'INVALID_INPUT',
  'REF_MISMATCH',
  'NOT_FOUND',
  'BUILD_UNAVAILABLE',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_ERROR',
  'UPSTREAM_NON_JSON',
  'RATE_LIMITED',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface GnErrorDetails {
  /** The build the call used, once one was chosen, and whether it was defaulted (spec B4). */
  readonly build?: 'GRCh37' | 'GRCh38';
  readonly buildDefaulted?: boolean;
  /** Text from upstream, shown as quoted upstream data, never as the server's own words (X4). Sanitized on construction (X3). */
  readonly upstreamText?: string;
  /** HTTP status of the failed upstream request. */
  readonly status?: number;
  /** Seconds after which to retry, from upstream's `Retry-After` (E5a). */
  readonly retryAfterSeconds?: number;
}

/** A failure with an E4 code. `message` is the server's own text and says what the caller can change. */
export class GnError extends Error {
  readonly details: GnErrorDetails;

  constructor(
    readonly code: ErrorCode,
    message: string,
    details: GnErrorDetails = {},
  ) {
    super(message);
    this.name = 'GnError';
    this.details =
      details.upstreamText === undefined ? details : { ...details, upstreamText: sanitizeUpstreamText(details.upstreamText) };
  }
}
