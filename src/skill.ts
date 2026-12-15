// The workflow skill (spec §5a), served through the MCP skills extension (SEP-2640) to clients that
// support it (K1). Its text adds to the server instructions and tool descriptions and replaces none
// of them (K3): every warning the tools give stays in their descriptions and in warnings[].
// A change to this text is a behaviour change and comes with the eval comparison (docs/process.md §8).
import type { McpServer } from '@modelcontextprotocol/server';
import { SkillsExtension, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { RESEARCH_USE, WRONG_BUILD } from './meta.js';

/** The skill's name, which is also its folder: its files are served as `skill://annotating-variants/…`. */
export const SKILL_NAME = 'annotating-variants';

export const SKILL_DESCRIPTION =
  'How to annotate human variants well with the genome-nexus-mcp tools, covering confirming the genome build for coordinates, ' +
  'choosing include values, handling needs_disambiguation, and why protein numbering differs between isoforms. ' +
  'Use it before annotating a variant or answering a question about one with these tools.';

/** SKILL.md, frontmatter included (K2). */
export const SKILL_MD = [
  '---',
  `name: ${SKILL_NAME}`,
  `description: ${SKILL_DESCRIPTION}`,
  '---',
  '',
  '# Annotating variants with genome-nexus-mcp',
  '',
  `${RESEARCH_USE} Say so when you give the user an annotation, a classification or a hotspot call.`,
  '',
  'Every result carries `warnings[]` and `provenance` (build, whether it was defaulted, transcript, isoform source, data notes). Read the warnings before you interpret a result, and pass them on to the user.',
  '',
  '## 1. Confirm the build for coordinate input',
  '',
  'Genomic HGVS (`7:g.140453136A>T`), chromosome,start,end,ref,alt (`7,140453136,140453136,A,T`) and dbSNP rsIDs (`rs113488022`) need `genome_build`, GRCh37 or GRCh38; the tools refuse them without it.',
  '',
  `- ${WRONG_BUILD}`,
  '- Take the build from the variant\'s source: a VCF header, a report, a paper\'s methods. If it doesn\'t say, ask the user. Don\'t pick one because it is more common.',
  '- On a reference-allele mismatch for genomic HGVS or chromosome,start,end,ref,alt input, `annotate_variant` returns `REF_MISMATCH` and, when the server has the other build turned on, says whether the variant matches there (batch rows get no such check). That is a hint, not a fix: call again with the other build only if the variant\'s source supports it, and tell the user which build you used.',
  '- Gene and transcript input (`BRAF V600E`, `ENST00000288602:c.1799T>A`) uses the server\'s default build unless you pass `genome_build`; `provenance` says when the build was defaulted. Name the build in your answer.',
  '- GRCh38 results come from older Genome Nexus software and live Ensembl VEP, so they can change between calls on different days.',
  '',
  '## 2. Ask for the extra data the question needs',
  '',
  '`annotate_variant` and `annotate_variants_batch` return the core annotation by default. Each `include` value answers one question:',
  '',
  '| Question | `include` |',
  '|---|---|',
  '| What clinical significance has ClinVar recorded for it (e.g. pathogenic)? Mostly germline classifications, not somatic oncogenicity. | `clinvar` |',
  '| Is it a cancer hotspot? | `hotspots` |',
  '| How common is it in the population (gnomAD)? | `population_frequency` |',
  '| Does it hit a post-translational modification site? | `ptms` |',
  '| How damaging is the protein change? Missense changes only. | `mutation_assessor` |',
  '',
  'Ask only for what the question needs.',
  '',
  '- `unavailable` means the data couldn\'t be read for this variant or build. It is not "none found": say that it couldn\'t be checked.',
  '- A hotspot with `status: possible` matched a hotspot keyed to another transcript, or one on GRCh38, whose numbering may differ. Report it as possible, not confirmed.',
  '- To list a gene\'s hotspots, use `get_cancer_hotspots`. To ask whether one variant is a hotspot, use `annotate_variant` with `include: ["hotspots"]`.',
  '',
  '## 3. When a result says needs_disambiguation',
  '',
  '`status: needs_disambiguation` is not an error. It means one input stands for several variants:',
  '',
  '- a gene with a protein change that several genomic changes cause (KRAS Q61H, which two single-nucleotide changes cause), which returns the protein-level facts they share and no genomic fields such as ClinVar, population frequency or rsID;',
  '- an rsID with several alternate alleles (rs113488022), which annotates none of them.',
  '',
  'Each entry of `candidates` has an `input`. Don\'t choose a candidate for the user:',
  '',
  '1. If the variant\'s source names the nucleotide change or the alternate allele, annotate that candidate by passing its `input` as `variant`, with the same `genome_build`.',
  '2. Otherwise show the user the candidates, with their changes, and ask which one they mean.',
  '3. Answer protein-level questions (the gene, the protein change, its consequence) from the shared fields, and say that the genomic-level facts depend on which candidate it is.',
  '',
  '`find_variants` lists the genomic variants behind a gene\'s protein or cDNA change without annotating them; an empty list, with a note, means none was found.',
  '',
  '## 4. Why protein numbering differs between isoforms',
  '',
  'A protein change is numbered on one transcript, and a gene\'s transcripts can number the same residue differently. On GRCh38, BRAF\'s V600E is p.V600E on the `mskcc` transcript (ENST00000646891) and p.V640E on ENST00000288602, the `uniprot` source\'s.',
  '',
  '- `isoform_source` picks the transcript: `mskcc` by default, or `uniprot`. Report the transcript together with the protein change.',
  '- When the other source\'s transcript gives a different protein change, the result has a warning showing both. Pass it on.',
  '- A change given on a protein ID is read in that protein\'s own numbering: on GRCh38, BRAF V600E is `ENSP00000288602:p.Val640Glu`, and `ENSP00000288602:p.Val600Glu` fails.',
  '- Positions from elsewhere (a hotspot list, a paper, a domain) may be on another transcript. `lookup_gene` returns both sources\' transcripts when they differ, `get_cancer_hotspots` names the transcript each hotspot is keyed to, and `get_protein_domains` gives residues in its transcript\'s own numbering.',
  '',
].join('\n');

/** The catalog, built once: one extension instance serves every server it is attached to. */
const catalog = SkillsExtension.load(memorySkillFiles({ [`${SKILL_NAME}/SKILL.md`]: SKILL_MD }), { strict: true });

/** The extension, ready to attach (K1). Resolved before any server is created. */
export const skills = await catalog;

/** Serves the skill on `server` through `skills/list`, `skills/get` and `skill://` resources (K1). Call before connecting. */
export function attachSkill(server: McpServer): void {
  skills.attach(server);
}
