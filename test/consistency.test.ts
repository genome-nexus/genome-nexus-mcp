// Consistency tests (docs/process.md §5), so docs can't drift from code: every repository path named
// in the agent instructions and skills exists, and the server's instructions and tool descriptions
// name only tools the server has.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { connect } from './support/mcp.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** AGENTS.md, CLAUDE.md, and every Markdown file of the skills, agents and rules under .claude/. */
function instructionFiles(): string[] {
  const under = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? under(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : [],
    );
  return ['AGENTS.md', 'CLAUDE.md', ...under('.claude/skills'), ...under('.claude/agents'), ...under('.claude/rules')];
}

/** Named on purpose before they exist, with the reason. */
const NOT_YET: Readonly<Record<string, string>> = {
  'dist/': 'build output (npm run build); CI checks before it builds',
  'docs/learnings/': 'created by the first milestone retro (AGENTS.md "Retro points")',
};

/**
 * Repository paths named in a Markdown file: backticked or linked text with no placeholder or glob that
 * starts with an entry at the repository root, or that has a folder and a file extension (so a file
 * in a folder that doesn't exist counts too). API routes, branches and git refs are left out, since
 * they have neither.
 */
function namedPaths(markdown: string): string[] {
  const root = new Set(readdirSync(ROOT));
  const candidates = [...markdown.matchAll(/`([^`\s]+)`/g), ...markdown.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)].map((m) => m[1] ?? '');
  const pathLike = (p: string) => root.has(p.replace(/^\.\//, '').split('/')[0] ?? '') || /^[\w.-]+\/[\w./-]*\.[a-z]{2,4}$/.test(p);
  return candidates.filter((p) => !/^[a-z]+:/.test(p) && !/[{}<>*]|YYYY/.test(p) && pathLike(p));
}

describe('consistency', () => {
  it.each(instructionFiles())('every repository path named in %s exists', (file) => {
    const notYet = (p: string) => Object.keys(NOT_YET).some((prefix) => p === prefix || p.startsWith(prefix));
    const missing = namedPaths(read(file)).filter((p) => !notYet(p) && !existsSync(join(ROOT, p)));
    expect(missing).toEqual([]);
  });

  it('finds the paths it is meant to check', () => {
    expect(
      namedPaths('See `docs/spec.md`, [the plan](docs/plan.md#m2), `bench/run.mjs` and `claude/*`, `/annotation`, `src/{a}.ts`, `origin/main`.'),
    ).toEqual(['docs/spec.md', 'bench/run.mjs', 'docs/plan.md']);
  });

  it('names only tools the server has, in its instructions and tool descriptions', async () => {
    // Every tool the spec defines (§5 lists each as **`name`**).
    const specTools = [...read('docs/spec.md').matchAll(/^\*\*`([a-z_]+)`\*\*/gm)].map((m) => m[1] ?? '');
    expect(specTools).toContain('annotate_variant');
    expect(specTools).toContain('get_server_info');

    for (const env of [{}, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }]) {
      const client = await connect(env);
      const { tools } = await client.listTools();
      const registered = tools.map((t) => t.name);
      expect(registered.every((name) => specTools.includes(name))).toBe(true);
      const texts = [client.getInstructions() ?? '', ...tools.map((t) => JSON.stringify([t.title, t.description, t.inputSchema]))];
      const named = specTools.filter((name) => texts.some((text) => new RegExp(`\\b${name}\\b`).test(text)));
      expect(named.filter((name) => !registered.includes(name))).toEqual([]);
    }
  });
});
