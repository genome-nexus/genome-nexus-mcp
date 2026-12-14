// Logging. Over stdio, lines go to stderr (C2). Over HTTP, each line is JSON on stdout with tool,
// build, latency and status only (H5). Neither ever holds a variant, a tool argument or a user (X5).
import { SERVER_NAME } from './meta.js';

export interface LogLine {
  readonly tool: string | null;
  readonly build: string | null;
  readonly latency_ms: number | null;
  readonly status: string;
}

/** One JSON line with exactly H5's four fields, whatever else the caller passed. */
export function jsonLine(line: LogLine): string {
  return JSON.stringify({ tool: line.tool, build: line.build, latency_ms: line.latency_ms, status: line.status });
}

let unexpected: (kind: string) => void = (kind) => console.error(`${SERVER_NAME}: unexpected ${kind} in a tool call`);

/** Reports an unexpected error in a tool call by its type only: its message could hold the variant (X5). */
export function logUnexpected(kind: string): void {
  unexpected(kind);
}

/** Sends `logUnexpected` to `write` as a JSON line, for the HTTP transport (H5). */
export function logUnexpectedAsJson(write: (line: string) => void): void {
  unexpected = (kind) => write(jsonLine({ tool: null, build: null, latency_ms: null, status: `unexpected ${kind}` }));
}

/**
 * Writes a line to stdout: only for the HTTP transport (H5). Over stdio, stdout carries protocol
 * messages only (C2), and nothing on that path calls this.
 */
export function stdoutLine(line: string): void {
  // eslint-disable-next-line no-restricted-properties -- H5: over HTTP, logs go to stdout.
  process.stdout.write(`${line}\n`);
}
