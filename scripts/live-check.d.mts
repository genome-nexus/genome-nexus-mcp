// Types for the parts of scripts/live-check.mjs that test/live-check.test.ts imports.
export interface RouteFailure { build: string; url: string; problem: string }
export interface Step { name: string; ok: boolean; failures: string[] }
export const BUILDS: Record<string, string>;
export const I7_ROUTES: string[];
export const DIFF_LIMIT: number;
export const FAILURE_LIMIT: number;
export const REPORT_LIMIT: number;
export function fence(text: string): string;
export function quiet(text: string): string;
export function routeProblem(status: number, body: string): string | null;
export function checkRoutes(
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>,
  builds?: Record<string, string>,
  routes?: string[],
): Promise<RouteFailure[]>;
export function failedTests(report: unknown, root?: string): string[];
export function truncate(diff: string, limit?: number): string;
export function report(input: {
  date: string;
  runUrl: string;
  routes: RouteFailure[];
  steps: Step[];
  diffStat: string;
  diff: string;
}): { drift: boolean; text: string; issue: string };
