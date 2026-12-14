// get_server_info (spec A19): per build, whether it is turned off (B9) or reachable, upstream's server and VEP
// versions, each data source's version and the data notes (B8). Reachability needs a live answer, so /version is
// fetched afresh, which also refreshes its cache (U2).
import type { Deadline, GenomeNexusClient } from './client.js';
import { BUILDS, type Build, type Config } from './config.js';
import { licenceOf } from './enrich.js';
import { GnError, type ErrorCode } from './errors.js';
import { record, text } from './fields.js';
import { ALPHAMISSENSE_NOTE, GRCH38_NOTE, upstreamHost, versionOf } from './provenance.js';
import { MAX_UPSTREAM_TEXT } from './text.js';

export interface ServerInfoArgs {
  readonly genome_build?: Build | undefined;
}

export interface SourceInfo {
  readonly id: string | null;
  readonly source: string;
  readonly version: string | null;
  readonly licence_url: string | null;
  readonly url: string | null;
}

export interface BuildInfo {
  readonly build: Build;
  readonly build_defaulted: false;
  readonly status: 'reachable' | 'unreachable' | 'disabled';
  readonly upstream_host: string | null;
  readonly error: { readonly code: ErrorCode; readonly message: string } | null;
  readonly genome_nexus_version: string | null;
  readonly vep: { readonly server_version: string | null; readonly cache_version: string | null } | null;
  readonly data_sources: readonly SourceInfo[] | null;
  readonly data_notes: readonly string[];
}

export interface ServerInfo {
  readonly builds: readonly BuildInfo[];
  readonly warnings: readonly string[];
}

/**
 * One named build is a call to that build like any other: turned off is `BUILD_UNAVAILABLE` (B9) and a failed
 * /version is the call's error (E5–E6). With no build named, each build is reported, and one that fails is
 * `unreachable` with the code it failed with, so the other is still reported; the call's deadline still ends
 * the call (E5b).
 */
export async function serverInfo(client: GenomeNexusClient, config: Config, args: ServerInfoArgs, deadline: Deadline): Promise<ServerInfo> {
  if (args.genome_build !== undefined) {
    const build = args.genome_build;
    try {
      const builds = [reachable(config, build, await client.version(build, deadline, { fresh: true }))];
      return { builds, warnings: builds.flatMap(unlisted) };
    } catch (err) {
      if (!(err instanceof GnError)) throw err;
      // B4: an error after the build was chosen names it.
      throw new GnError(err.code, forThisTool(err, build), { ...err.details, build, buildDefaulted: false });
    }
  }
  const builds = await Promise.all(
    BUILDS.map(async (build): Promise<BuildInfo> => {
      if (config.baseUrls[build] === null) return empty(build, 'disabled', null, null);
      try {
        return reachable(config, build, await client.version(build, deadline, { fresh: true }));
      } catch (err) {
        if (deadline.signal.aborted || !(err instanceof GnError)) throw err;
        return empty(build, 'unreachable', upstreamHost(config, build), { code: err.code, message: forThisTool(err, build) });
      }
    }),
  );
  const warnings = builds.flatMap((b) =>
    b.status === 'unreachable' ? [`Genome Nexus for ${b.build} (${b.upstream_host ?? 'unknown host'}) could not be reached: ${b.error?.code ?? 'UPSTREAM_ERROR'}.`] : unlisted(b),
  );
  return { builds, warnings };
}

/** A reachable build whose /version lists no sources: which it serves is unknown, not none (F2). */
function unlisted(b: BuildInfo): string[] {
  return b.status === 'reachable' && b.data_sources === null
    ? [`Genome Nexus for ${b.build} did not list its data sources in /version, so which sources it serves is unknown; that is not the same as having none.`]
    : [];
}

/**
 * E4: what the caller can change. The client's messages for a turned-off build, a non-JSON answer and a status that
 * isn't retried speak of a variant or an input, which this tool doesn't take; the others (timeouts, network errors,
 * 5xx, 429) already fit.
 */
function forThisTool(err: GnError, build: Build): string {
  const setting = `GENOME_NEXUS_BASE_URL_${build.toUpperCase()}`;
  if (err.code === 'BUILD_UNAVAILABLE') return `${build} is turned off on this server. Call get_server_info without genome_build to see the builds it serves.`;
  if (err.code === 'UPSTREAM_NON_JSON') return `Genome Nexus for ${build} answered /version with something other than JSON. If this server uses a self-hosted Genome Nexus, check ${setting}; otherwise try again later.`;
  const status = err.details.status;
  if (err.code === 'UPSTREAM_ERROR' && status !== undefined && ![502, 503, 504].includes(status)) {
    return `Genome Nexus for ${build} answered /version with HTTP ${status}. If this server uses a self-hosted Genome Nexus, check ${setting}; otherwise try again later.`;
  }
  return err.message;
}

function empty(build: Build, status: 'disabled' | 'unreachable', host: string | null, error: BuildInfo['error']): BuildInfo {
  return { build, build_defaulted: false, status, upstream_host: host, error, genome_nexus_version: null, vep: null, data_sources: null, data_notes: [] };
}

/** "NA" is upstream's word for a version it doesn't report. */
const known = (value: unknown): string | null => {
  const v = text(value);
  return v === null || v === 'NA' ? null : v;
};

function reachable(config: Config, build: Build, body: unknown): BuildInfo {
  const v = record(body);
  const vepBlock = v['vep'];
  const vep = record(vepBlock);
  const sources: unknown = v['annotationSourcesInfo'];
  return {
    build,
    build_defaulted: false,
    status: 'reachable',
    upstream_host: upstreamHost(config, build),
    error: null,
    genome_nexus_version: versionOf(body),
    vep:
      typeof vepBlock === 'object' && vepBlock !== null && !Array.isArray(vepBlock)
        ? { server_version: known(record(vep['server'])['version']), cache_version: known(record(vep['cache'])['version']) }
        : null,
    // No list is "not reported", not "none listed" (F2).
    data_sources: !Array.isArray(sources) ? null : sources.flatMap((s): SourceInfo[] => {
      const r = record(s);
      const id = text(r['id']);
      const name = text(r['name']) ?? id;
      if (name === null) return [];
      // The licence URL only where this server lists the source and checked it (E2); upstream's own link apart.
      return [{ id, source: name, version: known(r['version']), licence_url: id === null ? null : licenceOf(id), url: homePage(r['url']) }];
    }),
    data_notes: build === 'GRCh38' ? [GRCH38_NOTE, ALPHAMISSENSE_NOTE] : [],
  };
}

/** An http(s) URL from upstream, or null; null too when it is over X3's cap, before or after normalising. */
function homePage(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_UPSTREAM_TEXT) return null;
  const url = text(value);
  if (url === null) return null;
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.href.length <= MAX_UPSTREAM_TEXT ? u.href : null;
  } catch {
    return null;
  }
}
