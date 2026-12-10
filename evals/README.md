# Evals

The executable form of `docs/spec.md` (`docs/process.md` §8). Each question is independent and read-only and has one answer that can be checked by string match. Every expected answer was checked against the live Genome Nexus API on the stated build; the `verified` field says how.

## Format

`questions.json` is an array of:

| Field | Meaning |
|---|---|
| `id` | Stable ID (`q01` …). Never reused. |
| `question` | What the eval agent is asked, including the build and the answer format. |
| `answer` | The expected answer. |
| `tier` | `pr`: answers that shouldn't change, run on every PR. `weekly`: answers from data that upstream updates (ClinVar, versions), run by the weekly live check. |
| `criteria` | Spec criteria the question exercises. |
| `findings` | Findings (F…, in #1) the question guards against. |
| `verified` | The upstream call and result that confirmed the answer, and what would change it. |

## Scoring

The eval agent ends its reply with a line `ANSWER: <answer>`. A question passes when that line's text, trimmed, equals `answer`, ignoring case. A run also records tool calls per question and tool errors (`isError` results).

## Running

The harness and the `eval-run` skill come in M2 (`docs/plan.md`). The harness runs headless Claude Code (`claude -p`) with only this server configured, from an empty directory with project settings off, so the eval agent doesn't see this repo's instructions.

- **Every PR:** the `pr` tier answerable at that milestone, against the server built from `main` and from the PR head, with Opus. When a PR changes tool descriptions, server instructions or the skill, Haiku runs too.
- **Weekly:** both tiers against the live API, with no model involved, for the drift check (§5 of the process).
- **Release bar (G4):** every `pr`-tier question passes on Opus, and at least 80% on Haiku.

## Changing an answer

An implementation PR may change an expected answer, but its "Changed expected answers" section lists each change with the reason and a new `verified` note. Never delete a question to make a run pass.
