// Types for the parts of scripts/pr-size.mjs that test/pr-size.test.ts imports.
export interface NumstatEntry { path: string; oldPath?: string; added: number; deleted: number; binary: boolean }
export interface Bucket { lines: number; files: number }
export interface Tally {
  counted: { lines: number; added: number; deleted: number; files: number };
  areas: Record<string, Bucket>;
  leftOut: Bucket;
  kinds: Record<string, Bucket>;
  binary: string[];
}
export const AREAS: string[];
export const LEFT_OUT: string[];
export function classify(path: string): { counted: boolean; group: string };
export function parseNumstat(text: string): NumstatEntry[];
export function tally(entries: NumstatEntry[]): Tally;
export function format(t: Tally, refs: { base: string; head: string; mergeBase: string }): string;
export function parseArgs(argv: string[]): { base?: string; head?: string; help?: boolean; error?: string };
export function prSize(refs: { base: string; head: string }, cwd?: string, env?: NodeJS.ProcessEnv): string;
