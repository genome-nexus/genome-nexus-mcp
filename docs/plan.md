# genome-nexus-mcp — Plan (v1)

Status: **draft for gate G2** (#14). How the spec (`docs/spec.md`) gets built. Each milestone is a few small PRs (about 400 changed lines at most, `AGENTS.md`), then a milestone retro. Criterion IDs are from the spec; eval IDs are from `evals/questions.json`.

## Milestones

Vertical slices: something usable after M2, then one slice per milestone.

### M2 — `annotate_variant` on genomic input

| Task | Criteria | Notes |
|---|---|---|
| T2.1 Scaffolding | C2 | Node 22 LTS, TypeScript (strict, ESM), the official MCP SDK, zod; Vitest; ESLint with `max-lines` 400 and no `.skip`/`.only`; CI fails on any skipped test; `npm run check` (typecheck, lint, test); CI on `pull_request` with `contents: read`; the Stop hook and dependency install in the SessionStart hook (`docs/process.md` §5); `AGENTS.md` Commands section. |
| T2.2 Config and upstream client | C1, B1, B9, E5, E5a, E5b, E6, U1, U2, X1 | Build→URL map, timeouts, one retry, JSON guard, error mapping, `/version` cache. Fixtures recorded through the real client (record/replay), re-recordable with one script. |
| T2.3 `annotate_variant`, genomic HGVS and chr/start/end/ref/alt | B2, B4–B8, I1, A1–A4, A6–A9, E1–E4, E7, E8, X2–X5 | stdio server with server instructions. The CI items from `docs/process.md` §5 that need a server: behaviour snapshots in `test/behavior/` regenerated and compared in CI, the MCP Inspector `tools/list --strict` and `tools/call` smoke test, and the consistency tests. |
| T2.4 Eval harness, `eval-run` and `milestone` skills | — | Isolated `claude -p` runs, the comparison report for PRs (`docs/process.md` §8). From here on, every PR carries an eval report. The `milestone` skill (`docs/process.md` §7), the standard loop for each milestone, is used from M3 on. |

Evals answerable after M2 (the first milestone whose tools are meant to answer them, though an agent may find an earlier route, e.g. q04 and q14 through `annotate_variant`; a question's `criteria` can include criteria from later milestones that it also exercises): `pr` q01, q10, q21; `weekly` q02, q03, q19.

### M3 — the other inputs

| Task | Criteria | Notes |
|---|---|---|
| T3.1 Gene + protein and gene + cDNA, through the selected transcript | B3, I2, I3, I4 | `/search` fallback with filtering; disambiguation result. Report the official symbol: upstream resolves synonyms (F23). |
| T3.2 Transcript HGVS and HGVS-g verification | B3, I2a, I4a, I5, I5a, I8 | The complement retry for the minus-strand bug (F18). |
| T3.3 rsID | I6 | Alleles from `allele_string` of `/annotation/dbsnp`; ambiguous when there are several (F22); an insertion's positions converted from VEP's convention (#60). |
| T3.4 Hotspot cross-check | A5 | Possible vs confirmed hotspots (F13, F17), matched by position and mutation type as upstream's annotation does (#67). |
| T3.5 Unknown gene or transcript | I7 | No suggestions (spec Q5, answered at G2). Detect not-found only on the endpoints I7 lists, by the response it lists for each, from recorded fixtures, and look up transcript IDs without their version (F23, F24). Unknown gene symbols are already found through `/ensembl/canonical-transcript` (T3.1); the canonical-gene endpoints are first called by `lookup_gene`, so their part of I7 is in T4.1. |

Evals answerable after M3: add `pr` q05, q06, q07, q08, q11, q15, q16, q22, q23, q24, q25; `weekly` q09, q17.

### M4 — the other tools and batch

| Task | Criteria | Notes |
|---|---|---|
| T4.1 `lookup_gene`, `get_protein_domains`, `get_cancer_hotspots` | B3, A16, A17, A18, E9, I7 | I7 for `/ensembl/canonical-gene/hgnc/{symbol}` and `/entrez/{id}`, which `lookup_gene` is the first to call (#76). |
| T4.2 `find_variants` | A15, E9 | Reuses M3's resolution. |
| T4.3 `annotate_variants_batch` | A8 (batch rows), A10–A14, E7 | Measure 200-item batches on both builds against the spec's defaults for `GENOME_NEXUS_BATCH_TIMEOUT_MS`, `GENOME_NEXUS_CALL_TIMEOUT_MS` and `GENOME_NEXUS_UPSTREAM_CONCURRENCY`; propose any change as a spec amendment. Re-query items that fail with no cause singly, with a test for a batch that is all on the wrong build (E7, F24). |
| T4.4 `get_server_info` | A19 | |
| T4.5 Weekly live check | — | Scheduled workflow that calls the tools against the live API with no model, and opens an issue on drift. It also checks that a known ID still gets HTTP 200 from each endpoint I7 lists, so a removed route isn't read as "not found". The `weekly` eval tier is run by hand in an agent session until a maintainer schedules one (`evals/README.md`, #125). |

Evals answerable after M4: add `pr` q04, q12, q13, q14, q26, q27; `weekly` q18, q20. That is every question.

### M5 — skill and stdio alpha

| Task | Criteria | Notes |
|---|---|---|
| T5.1 Workflow skill over MCP | K1–K3 | Eval comparison with and without the skill. |
| T5.2 README | R2 | Privacy note; self-hosting. |
| T5.3 Release candidate | R1 | Release bar: every `pr`-tier eval passes on Opus, at least 80% on Haiku. Secure the `genome-nexus` npm org. Publishing is gate G4 and needs a maintainer's request in session. |

### M6 — hosted HTTP

| Task | Criteria | Notes |
|---|---|---|
| T6.1 Streamable HTTP transport | H1, H3, H5 | |
| T6.2 Rate limits and health | H2, H4 | Blocked on spec Q2–Q4. |
| T6.3 Container | — | Non-root user, no build toolchain in the runtime image, no baked-in credentials, a `.dockerignore`. |

## Ways of working

- **Order for fixing a wrong answer** (cbioportal-mcp lesson): first the response shape or normalization (trimming, warnings, error codes), then the tool description or schema, and only then the server instructions.
- **Evals** run on every PR from T2.4 on, with Opus; Haiku is added when tool descriptions, server instructions or the skill change (maintainer decision, G2 interview).
- **Fixtures** for GRCh38 assert only stable fields (F21).

## Decisions behind this plan

Made in the G2 interview (session, 2026-12-10): vertical-slice milestones; the agent drafts the eval questions and verifies each answer live; Opus on every PR plus Haiku for prompt changes; release bar of all `pr`-tier questions on Opus and 80% on Haiku. The maintainer then asked the agent to decide the rest; those choices are listed as assumptions in the G2 PR.
