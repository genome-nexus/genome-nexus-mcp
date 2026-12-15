// The workflow skill (spec §5a) through a real MCP client over an in-memory transport: served through
// the skills extension (K1), with the content K2 lists, adding to the descriptions without replacing them (K3).
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { GenomeNexusClient, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { INCLUDES } from '../src/enrich.js';
import { RESEARCH_USE, WRONG_BUILD } from '../src/meta.js';
import { ANNOTATE_VARIANT_DESCRIPTION, createServer, serverInstructions } from '../src/server.js';
import { SKILL_DESCRIPTION, SKILL_MD, SKILL_NAME } from '../src/skill.js';

/** A fetch that must not be called: serving the skill never calls upstream. */
const noUpstream: FetchLike = () => Promise.reject(new Error('upstream was called'));

async function connect() {
  const config = loadConfig({});
  const server = createServer(config, new GenomeNexusClient(config, { fetch: noUpstream, retryDelayMs: 0 }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const anyResult = z.looseObject({});
const skillEntry = z.looseObject({
  uri: z.string(),
  frontmatter: z.looseObject({ name: z.string(), description: z.string() }),
  resources: z.array(z.looseObject({ uri: z.string(), digest: z.string().optional(), size: z.number().optional() })),
});

describe('workflow skill (spec §5a)', () => {
  it('declares the skills extension and serves one skill through skills/list, skills/get and skill:// resources (K1)', async () => {
    const client = await connect();
    const capabilities = client.getServerCapabilities() as { extensions?: Record<string, unknown>; resources?: unknown } | undefined;
    expect(Object.keys(capabilities?.extensions ?? {})).toEqual(['io.modelcontextprotocol/skills']);
    expect(capabilities?.resources).toBeDefined();

    const list = z.object({ skills: z.array(skillEntry), nextCursor: z.string().optional() }).parse(await client.request({ method: 'skills/list', params: {} }, anyResult));
    expect(list.skills).toHaveLength(1);
    expect(list.nextCursor).toBeUndefined();
    const [listed] = list.skills;
    expect(listed?.uri).toBe(SKILL_URI);
    expect(listed?.frontmatter).toMatchObject({ name: SKILL_NAME, description: SKILL_DESCRIPTION });
    // The only file is SKILL.md, published with the digest and size of the text it serves.
    expect(listed?.resources.map((r) => r.uri)).toEqual([SKILL_URI]);
    expect(listed?.resources[0]?.size).toBe(Buffer.byteLength(SKILL_MD, 'utf8'));
    expect(listed?.resources[0]?.digest).toContain(sha256(SKILL_MD));

    const got = z.object({ skill: skillEntry }).parse(await client.request({ method: 'skills/get', params: { uri: SKILL_URI } }, anyResult));
    expect(got.skill).toEqual(listed);

    const read = await client.readResource({ uri: SKILL_URI });
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]).toMatchObject({ uri: SKILL_URI, text: SKILL_MD });
  });

  it('answers a skill or file it does not serve with an error, not content', async () => {
    const client = await connect();
    // The skill itself is served, so the errors below come from the extension, not from a missing method.
    await expect(client.request({ method: 'skills/get', params: { uri: SKILL_URI } }, anyResult)).resolves.toBeDefined();
    await expect(client.request({ method: 'skills/get', params: { uri: 'skill://other/SKILL.md' } }, anyResult)).rejects.toThrow(/No skill is served at skill:\/\/other\/SKILL\.md/);
    await expect(client.readResource({ uri: `skill://${SKILL_NAME}/references/GUIDE.md` })).rejects.toThrow(/Resource not found/);
    await expect(client.readResource({ uri: `skill://${SKILL_NAME}/../other/SKILL.md` })).rejects.toThrow(/Resource not found/);
  });

  it('serves the same skill from every server it is attached to, as the stateless HTTP transport creates one per request (K1)', async () => {
    const [a, b] = await Promise.all([connect(), connect()]);
    expect((await a.readResource({ uri: SKILL_URI })).contents).toEqual((await b.readResource({ uri: SKILL_URI })).contents);
  });

  it('covers the build, include values, needs_disambiguation, isoform numbering and research use (K2)', () => {
    // Research use (E8) and the wrong-build risk (B7), word for word as the instructions state them.
    expect(SKILL_MD).toContain(RESEARCH_USE);
    expect(SKILL_MD).toContain(WRONG_BUILD);
    expect(SKILL_MD).toMatch(/genome_build/);
    // Each include value, against the question it answers.
    const rows = [...SKILL_MD.matchAll(/^\| (.+\?).* \| `([a-z_]+)` \|$/gm)].map((m) => m[2]);
    expect(rows.sort()).toEqual([...INCLUDES].sort());
    // needs_disambiguation: the two cases and how to annotate a candidate.
    expect(SKILL_MD).toMatch(/needs_disambiguation/);
    expect(SKILL_MD).toMatch(/rsID with several alternate alleles/);
    expect(SKILL_MD).toMatch(/`candidates` has an `input`/);
    // Isoform numbering: both sources and an example in two numberings.
    expect(SKILL_MD).toMatch(/`mskcc` by default, or `uniprot`/);
    expect(SKILL_MD).toMatch(/p\.V600E on the `mskcc` transcript .* p\.V640E/);
  });

  it('names only tools the server has', async () => {
    const client = await connect();
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    const named = [...new Set([...SKILL_MD.matchAll(/\b(?:annotate|find|lookup|get)_[a-z_]+/g)].map((m) => m[0]))];
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(tools, name).toContain(name);
  });

  it('keeps the descriptions and instructions that carry A2, B7, E3 and E8, which the skill replaces none of (K3)', async () => {
    const client = await connect();
    expect(client.getInstructions()).toBe(serverInstructions(loadConfig({})));
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'annotate_variant')?.description).toBe(ANNOTATE_VARIANT_DESCRIPTION);
    for (const text of [client.getInstructions() ?? '', ANNOTATE_VARIANT_DESCRIPTION]) {
      expect(text).toContain(RESEARCH_USE);
      expect(text).toContain(WRONG_BUILD);
    }
    // Nothing the tools say points to the skill, so a client that never loads it misses nothing they say.
    for (const text of [client.getInstructions() ?? '', ...tools.map((t) => JSON.stringify(t))]) expect(text).not.toContain(SKILL_NAME);
  });
});
