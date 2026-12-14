// Shared parts of a row's provenance (E1): build notes, the upstream host and upstream's version.
import type { Deadline, GenomeNexusClient } from './client.js';
import type { Build, Config } from './config.js';
import { record, text } from './fields.js';

export const GRCH38_NOTE =
  'GRCh38 results come from older Genome Nexus server software and data, with VEP taken live from Ensembl, so they can change without notice.';
export const ALPHAMISSENSE_NOTE = 'AlphaMissense is not available on GRCh38, so its fields are null there, which does not mean "no score".';
const VERSION_WAIT_MS = 5_000;

/** Upstream's /version, which must not hold up a finished annotation for long (E5b): 5 s at most, else null. */
export function version(client: GenomeNexusClient, build: Build, deadline: Deadline): Promise<unknown> {
  return client.version(build, { signal: AbortSignal.any([deadline.signal, AbortSignal.timeout(VERSION_WAIT_MS)]), ms: deadline.ms, limit: deadline.limit }).then(
    (v) => v,
    () => null,
  );
}

export const versionOf = (body: unknown): string | null => text(record(record(record(body)['genomeNexus'])['server'])['version']);

export const upstreamHost = (config: Config, build: Build): string => new URL(config.baseUrls[build] ?? 'http://unavailable').host;
