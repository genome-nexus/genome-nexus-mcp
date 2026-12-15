# Evals

The executable form of `docs/spec.md` (`docs/process.md` §8). Each question is independent and read-only and has one answer that can be checked by string match. Every expected answer was checked against the live Genome Nexus API on the stated build; the `verified` field says how.

## Format

`questions.json` is an array of:

| Field | Meaning |
|---|---|
| `id` | Stable ID (`q01` …). Never reused. |
| `question` | What the eval agent is asked, including the build and the answer format. |
| `answer` | The expected answer. |
| `tier` | `pr`: answers that shouldn't change, run on every PR. `weekly`: answers that an upstream change could change (ClinVar, versions and source lists, anything resolved through GRCh38's live VEP, known upstream bugs that may be fixed), run in the weekly pass (see "Weekly" under Running). A GRCh38 question is `pr` only when nothing upstream updates without a release can change its answer: the reference genome (q10, a reference-allele check against GRCh38 that live VEP can't change) or upstream's own isoform-override table (q04). |
| `milestone` | The first milestone whose tools are meant to answer it (`docs/plan.md`), even if an agent could find an earlier route (q04 and q14 through `annotate_variant`). It mirrors the plan's "Evals answerable after" lists, which a consistency test keeps it in step with; the harness doesn't read it, and `eval-run` picks questions by `--ids` from those lists. |
| `criteria` | Spec criteria the question exercises. |
| `findings` | Findings (F…, in #1) the question guards against. |
| `verified` | The upstream call and result that confirmed the answer, and what would change it. |

## Scoring

The eval agent ends its reply with a line `ANSWER: <answer>`. A question passes when that line's text, trimmed, equals `answer`, ignoring case. A run also records tool calls per question and tool errors (`isError` results).

## Running

`evals/harness.ts` runs each question through headless Claude Code (`claude -p`) with only this server configured. Each run starts from a fresh empty directory, with project settings and every built-in tool off. The eval agent then sees none of this repo's instructions and can reach Genome Nexus only through the server. A run counts as failed when the server didn't connect, when `claude -p` didn't list the agent's tools, or when the agent had any tool besides the server's. So does a correct answer given without calling the server. User-level settings still load (`--setting-sources user`, which keeps the login working), so on your own machine a user-level `CLAUDE.md` or skill can reach the eval agent; run from a cloud session, or check `~/.claude`, before trusting a result. Node 22.18 or later runs the harness directly:

```bash
npm run build
node evals/harness.ts run --server dist/index.js --model opus --label head --ids q01,q10,q21 --out head.json
node evals/harness.ts compare main.json head.json --base-questions main-questions.json
```

`run` also takes `--tier`, `--questions` (default: the `questions.json` next to the harness) and `--concurrency` (default 2), refuses any other flag, and writes a JSON report. It exits non-zero when any run was invalid (for example, `claude` not logged in), with the cause in that question's error. Run both builds on the PR head's questions, so they answer the same ones; pick the milestone's questions with `--ids` from the plan's "Evals answerable after" lists. `run` passes the server the proxy settings and any `GENOME_NEXUS_*` variables from its own environment; behind an HTTPS proxy, set `NODE_USE_ENV_PROXY=1`. `compare` prints the Markdown report for a PR, with both builds, the model, and hashes of the questions and of what the agent was shown. Given `main`'s `questions.json` (for example from `git show origin/main:evals/questions.json`), it lists new questions, removed questions and changed expected answers separately, marking any the head run didn't answer. (An edit to a question's text alone isn't listed.) A failing cell shows the answer the agent gave. "Tool errors" counts every `isError` result, including errors a question means to provoke, such as q10's `REF_MISMATCH`. The `eval-run` skill (#34) builds `main` and the PR head and runs both.

- **Every PR:** the `pr` tier answerable at that milestone, against the server built from `main` and from the PR head, with Opus. When a PR changes tool descriptions, server instructions or the skill, Haiku runs too.
- **Weekly:** both tiers through the same harness, run by hand in an agent session until a maintainer schedules one: T4.5 (#93) set up only the weekly live check, since a scheduled session spends model usage (#125). A failing `weekly` question means upstream drift or a bug: open an issue, and change the expected answer only with a new `verified` note. The separate weekly live check (`docs/process.md` §5) calls the tools with no model involved.
- **Release bar (G4):** every `pr`-tier question passes on Opus, and at least 80% on Haiku. `weekly` results are reported with the release but don't block it.

## Changing an answer

An implementation PR may change an expected answer, but its "Changed expected answers" section lists each change with the reason and a new `verified` note. Never delete a question to make a run pass.
