# Evals

The executable form of `docs/spec.md` (`docs/process.md` §8). Each question is independent and read-only and has one answer that can be checked by string match. Every expected answer was checked against the live Genome Nexus API on the stated build; the `verified` field says how.

## Format

`questions.json` is an array of:

| Field | Meaning |
|---|---|
| `id` | Stable ID (`q01` …). Never reused. |
| `question` | What the eval agent is asked, including the build and the answer format. |
| `answer` | The expected answer. |
| `tier` | `pr`: answers that shouldn't change, run on every PR. `weekly`: answers from data that upstream can change (ClinVar, versions, GRCh38's live VEP, known upstream bugs that may be fixed), run once a week. |
| `criteria` | Spec criteria the question exercises. |
| `findings` | Findings (F…, in #1) the question guards against. |
| `verified` | The upstream call and result that confirmed the answer, and what would change it. |

## Scoring

The eval agent ends its reply with a line `ANSWER: <answer>`. A question passes when that line's text, trimmed, equals `answer`, ignoring case. A run also records tool calls per question and tool errors (`isError` results).

## Running

`evals/harness.ts` runs each question through headless Claude Code (`claude -p`) with only this server configured. Each run starts from a fresh empty directory, with project settings and every built-in tool off. The eval agent then sees none of this repo's instructions and can reach Genome Nexus only through the server. A run in which the server didn't connect, or in which the agent had any other tool, counts as failed. Node 22.18 or later runs the harness directly:

```bash
npm run build
node evals/harness.ts run --server dist/index.js --model opus --label head --ids q01,q10,q21 --out head.json
node evals/harness.ts compare main.json head.json
```

`run` also takes `--tier`, `--milestone` and `--concurrency` (default 2), and writes a JSON report. It passes the server the proxy settings and any `GENOME_NEXUS_*` variables from its own environment; behind an HTTPS proxy, set `NODE_USE_ENV_PROXY=1`. `compare` prints the Markdown report for a PR, with both builds, the model, and hashes of the questions and of what the agent was shown. It lists new questions and changed expected answers separately. "Tool errors" counts every `isError` result, including errors a question means to provoke, such as q10's `REF_MISMATCH`. The `eval-run` skill (#34) builds `main` and the PR head and runs both.

- **Every PR:** the `pr` tier answerable at that milestone, against the server built from `main` and from the PR head, with Opus. When a PR changes tool descriptions, server instructions or the skill, Haiku runs too.
- **Weekly:** both tiers through the same harness, from a scheduled agent session (set up in T4.5). A failing `weekly` question means upstream drift or a bug: open an issue, and change the expected answer only with a new `verified` note. The separate weekly live check (`docs/process.md` §5) calls the tools with no model involved.
- **Release bar (G4):** every `pr`-tier question passes on Opus, and at least 80% on Haiku. `weekly` results are reported with the release but don't block it.

## Changing an answer

An implementation PR may change an expected answer, but its "Changed expected answers" section lists each change with the reason and a new `verified` note. Never delete a question to make a run pass.
