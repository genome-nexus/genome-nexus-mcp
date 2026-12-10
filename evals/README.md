# Evals

The executable form of `docs/spec.md` (`docs/process.md` §8). Each question is independent and read-only and has one answer that can be checked by string match. Every expected answer was checked against the live Genome Nexus API on the stated build; the `verified` field says how.

## Format

`questions.json` is an array of:

| Field | Meaning |
|---|---|
| `id` | Stable ID (`q01` …). Never reused. |
| `question` | What the eval agent is asked, including the build and the answer format. |
| `answer` | The expected answer. |
| `tier` | `pr`: answers that shouldn't change, run on every PR. `weekly`: answers that an upstream change could change (ClinVar, versions and source lists, anything resolved through GRCh38's live VEP, known upstream bugs that may be fixed), run once a week. A GRCh38 question is `pr` only when nothing upstream updates without a release can change its answer: the reference genome (q10, a reference-allele check against GRCh38 that live VEP can't change) or upstream's own isoform-override table (q04). |
| `milestone` | The first milestone whose tools are meant to answer it (`docs/plan.md`), even if an agent could find an earlier route (q04 and q14 through `annotate_variant`); the harness runs only questions whose milestone is done. |
| `criteria` | Spec criteria the question exercises. |
| `findings` | Findings (F…, in #1) the question guards against. |
| `verified` | The upstream call and result that confirmed the answer, and what would change it. |

## Scoring

The eval agent ends its reply with a line `ANSWER: <answer>`. A question passes when that line's text, trimmed, equals `answer`, ignoring case. A run also records tool calls per question and tool errors (`isError` results).

## Running

The harness and the `eval-run` skill come in M2 (`docs/plan.md`). The harness runs headless Claude Code (`claude -p`) with only this server configured, from an empty directory with project settings off, so the eval agent doesn't see this repo's instructions.

- **Every PR:** the `pr` tier answerable at that milestone, against the server built from `main` and from the PR head, with Opus. When a PR changes tool descriptions, server instructions or the skill, Haiku runs too.
- **Weekly:** both tiers through the same harness, from a scheduled agent session (set up in T4.5). A failing `weekly` question means upstream drift or a bug: open an issue, and change the expected answer only with a new `verified` note. The separate weekly live check (`docs/process.md` §5) calls the tools with no model involved.
- **Release bar (G4):** every `pr`-tier question passes on Opus, and at least 80% on Haiku. `weekly` results are reported with the release but don't block it.

## Changing an answer

An implementation PR may change an expected answer, but its "Changed expected answers" section lists each change with the reason and a new `verified` note. Never delete a question to make a run pass.
