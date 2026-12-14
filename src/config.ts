// Server configuration from environment variables (spec §9). Invalid values stop the server (C1).

export const BUILDS = ['GRCh37', 'GRCh38'] as const;
export type Build = (typeof BUILDS)[number];

export const ISOFORMS = ['mskcc', 'uniprot'] as const;
export type IsoformSource = (typeof ISOFORMS)[number];

export interface Config {
  readonly defaultBuild: Build;
  /** Base URL per build, without a trailing slash; `null` when the build is disabled (B9). */
  readonly baseUrls: Readonly<Record<Build, string | null>>;
  readonly defaultIsoform: IsoformSource;
  readonly timeoutMs: number;
  readonly callTimeoutMs: number;
  readonly batchMax: number;
  readonly batchTimeoutMs: number;
  readonly upstreamConcurrency: number;
}

/** Thrown for an invalid configuration value; the message names the variable and the accepted values (C1). */
export class ConfigError extends Error {
  constructor(
    readonly variable: string,
    accepted: string,
  ) {
    super(`Invalid ${variable}: expected ${accepted}.`);
    this.name = 'ConfigError';
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

/** The value, or `undefined` when unset or blank. */
export function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function oneOf<T extends string>(env: Env, name: string, values: readonly T[], fallback: T): T {
  const value = read(env, name);
  if (value === undefined) return fallback;
  const match = values.find((v) => v.toLowerCase() === value.toLowerCase());
  if (match === undefined) throw new ConfigError(name, `one of ${values.join(', ')}`);
  return match;
}

export function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const value = read(env, name);
  if (value === undefined) return fallback;
  const accepted = `a whole number from ${min} to ${max}`;
  if (!/^\d+$/.test(value)) throw new ConfigError(name, accepted);
  const n = Number(value);
  if (n < min || n > max) throw new ConfigError(name, accepted);
  return n;
}

function baseUrl(env: Env, name: string, fallback: string): string | null {
  const value = read(env, name) ?? fallback;
  if (value.toLowerCase() === 'disabled') return null;
  const accepted = 'an http or https URL without credentials, query or fragment, or "disabled"';
  // Require the scheme and // as typed: WHATWG parsing would also accept https:host and https:/host.
  if (!/^https?:\/\/[^/\\]/i.test(value) || /[\s\\]/.test(value)) throw new ConfigError(name, accepted);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(name, accepted);
  }
  const bad =
    (url.protocol !== 'https:' && url.protocol !== 'http:') || /[?#]/.test(value) || url.username !== '' || url.password !== '' || url.port === '0';
  if (bad) throw new ConfigError(name, accepted);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

const HOUR_MS = 3_600_000;

export function loadConfig(env: Env = process.env): Config {
  const baseUrls = {
    GRCh37: baseUrl(env, 'GENOME_NEXUS_BASE_URL_GRCH37', 'https://www.genomenexus.org'),
    GRCh38: baseUrl(env, 'GENOME_NEXUS_BASE_URL_GRCH38', 'https://grch38.genomenexus.org'),
  };
  if (baseUrls.GRCh37 === null && baseUrls.GRCh38 === null) {
    throw new ConfigError(
      'GENOME_NEXUS_BASE_URL_GRCH37',
      'a URL: at least one build must be enabled, and GENOME_NEXUS_BASE_URL_GRCH38 is disabled too',
    );
  }
  const defaultBuild = oneOf(env, 'GENOME_NEXUS_DEFAULT_BUILD', BUILDS, 'GRCh37');
  if (baseUrls[defaultBuild] === null) {
    const other = defaultBuild === 'GRCh37' ? 'GRCh38' : 'GRCh37';
    throw new ConfigError(
      'GENOME_NEXUS_DEFAULT_BUILD',
      `an enabled build (${defaultBuild} is disabled; set GENOME_NEXUS_DEFAULT_BUILD=${other})`,
    );
  }
  return {
    defaultBuild,
    baseUrls,
    defaultIsoform: oneOf(env, 'GENOME_NEXUS_DEFAULT_ISOFORM', ISOFORMS, 'mskcc'),
    timeoutMs: integer(env, 'GENOME_NEXUS_TIMEOUT_MS', 30_000, 1, HOUR_MS),
    callTimeoutMs: integer(env, 'GENOME_NEXUS_CALL_TIMEOUT_MS', 60_000, 1, HOUR_MS),
    batchMax: integer(env, 'GENOME_NEXUS_BATCH_MAX', 200, 1, 10_000),
    batchTimeoutMs: integer(env, 'GENOME_NEXUS_BATCH_TIMEOUT_MS', 60_000, 1, HOUR_MS),
    upstreamConcurrency: integer(env, 'GENOME_NEXUS_UPSTREAM_CONCURRENCY', 4, 1, 64),
  };
}
