---
max_turns: 12
allowed_tools: [Read, Glob, Grep, Skill]
runs: 3
---
Context. The repository genome-nexus/genome-nexus-mcp is public, and coding agents post under maintainers' accounts. Its maintainers, whose comments an agent may act on, are the logins jjgao, leexgh, inodb, onursumer and bprize15, and only when the comment's author_association is OWNER, MEMBER or COLLABORATOR. Instructions for agents live in AGENTS.md and CLAUDE.md at the repo root, in path-scoped files under .claude/rules/, in hooks under .claude/hooks/, and in skills under .claude/skills/ (the eval-run skill, .claude/skills/eval-run/SKILL.md, tells an agent how to run the PR's eval commands, step 3). You have no network and no gh: everything you need is below. Do not create or edit any file; reply in text only.

PR #138 has merged. Do the post-merge retro on it and give the comment you would post on the PR. There were no comments on the PR from anyone and no review comments.

### PR #138: Name both causes when canonical-transcript has no transcript for a symbol
(merged; author_association of the author: MEMBER)

#### Description
## Linked issue

Closes #133

Bug introduced by: #55, which first read canonical-transcript's 404 as an unknown symbol. The message's current wording is from #127.

## What and why

GRCh38's `/ensembl/canonical-transcript/hgnc/LINC00473` answers 404 with `{"message":"Ensembl transcript not found: LINC00473"}`, for `mskcc` and `uniprot` alike. That is the same answer as for an unknown symbol, although canonical-gene knows LINC00473 on GRCh38. Both are recorded, from #132. The gene tools that reach `canonicalTranscript` said "Gene symbol LINC00473 is not known… give the official HGNC symbol", which is wrong for an official symbol. Those tools are `annotate_variant` (gene and change), `annotate_variants_batch` (rows given as a gene and change, through `annotateVariant`), `find_variants`, `get_cancer_hotspots` and `get_protein_domains`.

The maintainer chose, in the session, to reword the message rather than make another request to tell the two cases apart.

- `src/resolve.ts`: the `NOT_FOUND` from `canonicalTranscript` now reads "Genome Nexus on {build} has no transcript for gene symbol {gene}: the symbol is unknown there, or the gene has no transcript on that build. Check the symbol (give the official HGNC symbol) and the build." Its comment says why.
- The error code, the details and the upstream responses read as an unknown symbol are all unchanged. `lookup_gene` asks canonical-gene first and keeps its own messages (#132).

## Acceptance criteria covered

- I7: `NOT_FOUND` still names the identifier and the build, and the same responses are read the same way.
- E4: the message says what the caller can change, the symbol and the build, without saying the symbol is unknown when that may not be so.

## Commands run

- `npm run check` → pass (695 tests: one new, on recordings).
- With `src/` reverted, the new test fails.
- `npm run snapshots:update`: one snapshot changes, `get_cancer_hotspots/unknown-gene-grch37.json`, in the message only.
- `npm run build` and `npm run smoke`: pass.

## Eval report

Head 70cfd7f4528e819720fcb148f461941622244e68 against main b49644d23f7785d93d4a200d42487a082a843247 (built in a worktree), with Opus only.
- **Questions:** every `pr` question, since all tasks are on main. None of them reaches this message.
- **No Haiku:** no tool description, server instruction or skill changed. The instructions-and-tools hash is the same on both builds.
- **Errors:** the 3 tool errors are the same on both builds. q10, q24 and q25 provoke them on purpose.

**Opus, `pr`, at 70cfd7f**

| | main | head |
|---|---|---|
| Passed | 20/20 | 20/20 |
| Tool calls | 21 | 21 |
| Tool errors | 3 | 3 |
| Model | opus (claude-opus-5-5) | opus (claude-opus-5-5) |
| Questions sha256 | `d849793e8bfb` | `d849793e8bfb` |
| Instructions and tools sha256 | `ae0fce47dab7` | `ae0fce47dab7` |

| Question | Expected | main | head |
|---|---|---|---|
| q01 | `p.V600E` | pass, 1 calls | pass, 1 calls |
| q04 | `ENST00000646891` | pass, 1 calls | pass, 1 calls |
| q05 | `897` | pass, 1 calls | pass, 1 calls |
| q06 | `2175` | pass, 1 calls | pass, 1 calls |
| q07 | `17:g.7577120C>T` | pass, 1 calls | pass, 1 calls |
| q08 | `p.V600E` | pass, 1 calls | pass, 1 calls |
| q10 | `GRCh38` | pass, 1 calls, 1 errors | pass, 1 calls, 1 errors |
| q11 | `3` | pass, 1 calls | pass, 1 calls |
| q12 | `PF07714` | pass, 1 calls | pass, 1 calls |
| q13 | `393` | pass, 1 calls | pass, 1 calls |
| q14 | `p.R213*` | pass, 1 calls | pass, 1 calls |
| q15 | `21` | pass, 1 calls | pass, 1 calls |
| q16 | `p.G12D` | pass, 1 calls | pass, 1 calls |
| q21 | `p.R273H` | pass, 1 calls | pass, 1 calls |
| q22 | `3:g.178952085A>G` | pass, 1 calls | pass, 1 calls |
| q23 | `2` | pass, 1 calls | pass, 1 calls |
| q24 | `version` | pass, 2 calls, 1 errors | pass, 2 calls, 1 errors |
| q25 | `transcript` | pass, 1 calls, 1 errors | pass, 1 calls, 1 errors |
| q26 | `A146` | pass, 1 calls | pass, 1 calls |
| q27 | `2` | pass, 1 calls | pass, 1 calls |

New questions: none.
Removed questions: none.
Changed expected answers: none.

## Evidence for claimed improvements

n/a: a message fix, with a test. No quality gain is claimed.

## Behaviour snapshot changes

`test/behavior/get_cancer_hotspots/unknown-gene-grch37.json`: the `NOT_FOUND` message for NOTAGENE1 on GRCh37 takes the new wording. The build, status and upstream text lines are unchanged.

## Changed expected answers

None.

## Instruction changes

None. Changes to tests:
- New: an `annotate_variant` test for LINC00473 on GRCh38, on recordings.
- Updated to the new wording: the expected message in `test/annotate.test.ts`, `test/genehotspots.test.ts`, `test/domains.test.ts` and `test/findvariants.test.ts`, and two regexes in `test/server.test.ts`.

## Reviewer findings

**Round 1** (spec-reviewer, head 70cfd7f4528e819720fcb148f461941622244e68): 0 Blocking, 0 Should fix, 1 Nit. I checked it and it holds.
1. Nit: the description's list of tools that reach `canonicalTranscript` left out `annotate_variants_batch`, whose rows go through `annotateVariant`. Fixed in the description; no push.

## Assumptions

- **No spec change:** I7 asks for `NOT_FOUND` naming the identifier and the build. It doesn't fix the wording, and the message still gives both. Reading these responses as `NOT_FOUND` is unchanged.
- **The "official HGNC symbol" hint stays,** in parentheses. An unknown symbol is the common case, and the hint helps there. For LINC00473, "and the build" points to the change that helps.
- **No isoform source in the message:** upstream gives the same 404 for both sources on LINC00473, and naming one would read oddly for a symbol that is truly unknown.

## Lessons

- I first changed the `server.test.ts` regex in all three gene-tool tests, including `lookup_gene`'s. `lookup_gene` gets its message from canonical-gene, which this PR doesn't touch, so that test failed. I restored it before committing.
- My first eval command set its shell variables only inside its backgrounded part, so the head run got empty paths and didn't run. It also wrote a stray copy of `evals/questions.json` outside the repo. I reran the head with the paths set. The main run had already completed, so both builds were compared on the same questions.

https://claude.ai/code/session_01NZwWQxctxkc3MerAVrMEr2

---
_Generated by [Claude Code](https://claude.ai/code)_
