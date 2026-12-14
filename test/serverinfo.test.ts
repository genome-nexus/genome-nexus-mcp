// get_server_info (spec A19) on recorded /version responses, plus fakes for failures.
import { describe, expect, it } from 'vitest';
import { GenomeNexusClient, callDeadline, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { GnError } from '../src/errors.js';
import { serverInfo, type ServerInfoArgs } from '../src/serverinfo.js';
import { replayFetch } from './support/replay.js';

function info(args: ServerInfoArgs = {}, env: Record<string, string> = {}, fetch: FetchLike = replayFetch(), ms = 60_000) {
  const config = loadConfig(env);
  return serverInfo(new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }), config, args, callDeadline(ms));
}

async function failure(p: Promise<unknown>): Promise<GnError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GnError) return e;
    throw e;
  }
  throw new Error('expected a GnError');
}

/** Replays GRCh37 and answers GRCh38 with `grch38`, recording the hosts asked. */
function withGrch38(grch38: (init: RequestInit) => Promise<Response>) {
  const hosts: string[] = [];
  const replay = replayFetch();
  const fetch: FetchLike = (url, init) => {
    const host = new URL(url).host;
    hosts.push(host);
    return host === 'grch38.genomenexus.org' ? grch38(init) : replay(url, init);
  };
  return { fetch, hosts };
}

describe('get_server_info (A19)', () => {
  it('reports both builds when no build is named, with versions, data sources and data notes (q18, q20: A19, B8, E2)', async () => {
    const r = await info();
    expect(r.builds.map((b) => [b.build, b.status, b.upstream_host, b.build_defaulted])).toEqual([
      ['GRCh37', 'reachable', 'www.genomenexus.org', false],
      ['GRCh38', 'reachable', 'grch38.genomenexus.org', false],
    ]);
    const [grch37, grch38] = r.builds;
    expect(grch37?.genome_nexus_version).toMatch(/^\d+\.\d+/);
    expect(grch37?.vep).toEqual({ server_version: null, cache_version: '116' });
    expect(grch37?.data_notes).toEqual([]);
    expect(grch37?.data_sources).toContainEqual({
      id: 'cancer_hotspots',
      source: 'Cancer Hotspots',
      version: 'v3',
      licence_url: 'https://opendatacommons.org/licenses/odbl/1-0/',
      url: 'https://www.cancerhotspots.org/',
    });
    // q18: SIGNAL is listed on GRCh37 and not on GRCh38.
    expect(grch37?.data_sources?.some((s) => s.id === 'signal')).toBe(true);
    expect(grch38?.data_sources?.some((s) => s.id === 'signal')).toBe(false);
    // "NA" is upstream's word for no version.
    expect(grch38?.vep).toEqual({ server_version: null, cache_version: null });
    expect(grch38?.data_notes.join(' ')).toContain('GRCh38 results come from older Genome Nexus server software');
    expect(r.warnings).toEqual([]);
    for (const b of r.builds) expect(b.error).toBeNull();
  });

  it("gives a licence URL only for sources this server lists, and upstream's link apart (E2)", async () => {
    const r = await info({ genome_build: 'GRCh37' });
    const sources = r.builds[0]?.data_sources ?? [];
    expect(sources.length).toBeGreaterThan(5);
    expect(sources.find((s) => s.id === 'vep')?.licence_url).toBe('https://www.ebi.ac.uk/about/terms-of-use/');
    expect(sources.find((s) => s.id === 'pdb')).toMatchObject({ licence_url: null, url: 'https://www.rcsb.org/' });
    expect(sources.find((s) => s.id === 'xrefs')?.licence_url).toBeNull();
    for (const s of sources) expect(s.url).toMatch(/^https?:\/\//);
  });

  it('keeps only http(s) home pages and drops a source with no name or id (E2, X3)', async () => {
    const body = {
      genomeNexus: { server: { version: '9.9' } },
      vep: { server: { version: 'NA' }, cache: { version: '\u0007111' } },
      annotationSourcesInfo: [
        { id: 'odd', name: 'Odd', version: 'NA', url: 'javascript:alert(1)' },
        { id: 'plain', name: 'Plain', version: '1', url: 'https://example.org/plain' },
        // Under 500 characters as given, over it once percent-encoded (X3).
        { id: 'long', name: 'Long', version: '1', url: `https://example.org/${'é'.repeat(400)}` },
        { version: '2' },
      ],
    };
    const fetch: FetchLike = () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    const r = await info({ genome_build: 'GRCh37' }, {}, fetch);
    expect(r.builds[0]?.data_sources).toEqual([
      { id: 'odd', source: 'Odd', version: null, licence_url: null, url: null },
      { id: 'plain', source: 'Plain', version: '1', licence_url: null, url: 'https://example.org/plain' },
      { id: 'long', source: 'Long', version: '1', licence_url: null, url: null },
    ]);
    expect(r.builds[0]?.vep).toEqual({ server_version: null, cache_version: '111' });
  });

  it.each([
    ['no source list', { genomeNexus: { server: { version: '9' } } }],
    ['null', null],
    ['an array', []],
  ])('reports sources and VEP as not reported, with a warning, when /version gives %s (F2)', async (_, body) => {
    const fetch: FetchLike = () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    const r = await info({ genome_build: 'GRCh37' }, {}, fetch);
    expect(r.builds[0]).toMatchObject({ status: 'reachable', vep: null, data_sources: null });
    expect(r.warnings).toEqual([
      'Genome Nexus for GRCh37 did not list its data sources in /version, so which sources it serves is unknown; that is not the same as having none.',
    ]);
  });

  it('warns about an unlisted source list with no build named too (F2)', async () => {
    const { fetch } = withGrch38(() => Promise.resolve(new Response('{}', { status: 200 })));
    const r = await info({}, {}, fetch);
    expect(r.builds[0]?.data_sources?.length).toBeGreaterThan(5);
    expect(r.builds[1]).toMatchObject({ status: 'reachable', data_sources: null });
    expect(r.warnings).toEqual(['Genome Nexus for GRCh38 did not list its data sources in /version, so which sources it serves is unknown; that is not the same as having none.']);
  });

  it('reports one build when named', async () => {
    const r = await info({ genome_build: 'GRCh38' });
    expect(r.builds.map((b) => b.build)).toEqual(['GRCh38']);
  });

  it('reports a turned-off build as disabled without calling it (B9)', async () => {
    const { fetch, hosts } = withGrch38(() => Promise.reject(new Error('must not be called')));
    const r = await info({}, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, fetch);
    expect(r.builds[1]).toMatchObject({ build: 'GRCh38', status: 'disabled', upstream_host: null, error: null, vep: null, data_sources: null, data_notes: [] });
    expect(r.builds[0]?.status).toBe('reachable');
    expect(hosts).not.toContain('grch38.genomenexus.org');
  });

  it('returns BUILD_UNAVAILABLE when the named build is turned off (B9)', async () => {
    const e = await failure(info({ genome_build: 'GRCh38' }, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }));
    expect(e.code).toBe('BUILD_UNAVAILABLE');
    expect(e.message).toBe('GRCh38 is turned off on this server. Call get_server_info without genome_build to see the builds it serves.');
    expect(e.details).toMatchObject({ build: 'GRCh38', buildDefaulted: false });
  });

  it('reports a build that fails as unreachable with its code, and still reports the other (A19, E5)', async () => {
    const { fetch, hosts } = withGrch38(() => Promise.resolve(new Response('', { status: 503 })));
    const r = await info({}, {}, fetch);
    expect(r.builds[0]?.status).toBe('reachable');
    expect(r.builds[1]).toMatchObject({ build: 'GRCh38', status: 'unreachable', upstream_host: 'grch38.genomenexus.org', error: { code: 'UPSTREAM_ERROR' } });
    expect(r.builds[1]?.error?.message).toContain('HTTP 503');
    expect(r.warnings).toEqual(['Genome Nexus for GRCh38 (grch38.genomenexus.org) could not be reached: UPSTREAM_ERROR.']);
    // E5: one retry.
    expect(hosts.filter((h) => h === 'grch38.genomenexus.org')).toHaveLength(2);
  });

  it('returns the error when the named build fails (E5, E6)', async () => {
    const fetch: FetchLike = () => Promise.resolve(new Response('<html></html>', { status: 200 }));
    const e = await failure(info({ genome_build: 'GRCh37' }, {}, fetch));
    expect(e.code).toBe('UPSTREAM_NON_JSON');
    expect(e.message).toBe(
      'Genome Nexus for GRCh37 answered /version with something other than JSON. If this server uses a self-hosted Genome Nexus, check GENOME_NEXUS_BASE_URL_GRCH37; otherwise try again later.',
    );
    expect(e.details).toMatchObject({ build: 'GRCh37', buildDefaulted: false });
  });

  it('says what to check, not the input this tool lacks, for a status that is not retried (E4)', async () => {
    const { fetch } = withGrch38(() => Promise.resolve(new Response('', { status: 404 })));
    const r = await info({}, {}, fetch);
    expect(r.builds[1]?.error).toEqual({
      code: 'UPSTREAM_ERROR',
      message: 'Genome Nexus for GRCh38 answered /version with HTTP 404. If this server uses a self-hosted Genome Nexus, check GENOME_NEXUS_BASE_URL_GRCH38; otherwise try again later.',
    });
  });

  it('reports a rate-limited build as unreachable with RATE_LIMITED, without retrying (E5a)', async () => {
    const { fetch, hosts } = withGrch38(() => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '7' } })));
    const r = await info({}, {}, fetch);
    expect(r.builds[1]).toMatchObject({ status: 'unreachable', error: { code: 'RATE_LIMITED' } });
    expect(hosts.filter((h) => h === 'grch38.genomenexus.org')).toHaveLength(1);
  });

  // E5b as written: a build still pending at the call's deadline fails the whole call, and the other
  // build isn't reported (a question for a maintainer in the PR).
  it('times out the whole call when the deadline passes, even though the other build answered (E5b)', async () => {
    const { fetch } = withGrch38((init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })));
    const e = await failure(info({}, {}, fetch, 100));
    expect(e.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('asks upstream afresh each time rather than from the /version cache (A19, U2)', async () => {
    let calls = 0;
    const replay = replayFetch();
    const fetch: FetchLike = (url, init) => {
      calls++;
      return replay(url, init);
    };
    const config = loadConfig({});
    const client = new GenomeNexusClient(config, { fetch, retryDelayMs: 0 });
    await serverInfo(client, config, { genome_build: 'GRCh37' }, callDeadline(60_000));
    await serverInfo(client, config, { genome_build: 'GRCh37' }, callDeadline(60_000));
    expect(calls).toBe(2);
    // The fresh answer refreshes the cache, which annotations still use.
    await client.version('GRCh37', callDeadline(60_000));
    expect(calls).toBe(2);
  });
});
