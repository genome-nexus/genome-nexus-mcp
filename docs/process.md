# genome-nexus-mcp — Development Process

Status: **proposal under review (gate G0).** Comment inline on the PR; merging it means the process is approved. Nothing described here exists yet: the scaffolding (`CLAUDE.md`, skills, agents, hooks) follows in a separate PR once this is agreed. Sources are listed at the end; recommendations marked *[judgment]* are the author's rather than taken from a source.

Tracking issue: #1.

## 1. Goals

1. **You review intent at a few gates; the agent does everything else.**
2. **Evals are the executable form of the spec.**
3. **Mistakes and review feedback become durable improvements:** tests, hooks or instructions.
4. **Everything the agent learns lives in the repo.** Cloud sessions don't share personal or auto memory, so the repo is the only place learning survives between sessions.

## 2. Artifacts (all in the repo, all reviewed through PRs)

| Artifact | What it is | Size budget |
|---|---|---|
| `docs/spec.md` | What and why: users, scope, tools, and **numbered acceptance criteria** in EARS style ("WHEN the input is a gene + protein change THE SERVER SHALL …"). Links to spike findings. | short; review effort goes to intent |
| `docs/plan.md` | How: architecture, milestones, task list, each task referencing criterion IDs. | short |
| `evals/` | Eval tasks derived from the acceptance criteria, each with a stable, string-checkable answer, plus a harness and a baseline report. | 15–20 tasks to start |
| `CLAUDE.md` | Project instructions: commands, conventions, guardrails, pointers to skills and docs. | **< 200 lines** |
| `.claude/rules/*.md` | Path-scoped rules (e.g. only for `src/tools/**`), loaded only when relevant. | small files |
| `.claude/skills/` | Procedures (§5): how to do a milestone, a retro, an eval run. | < 500 lines each |
| `.claude/agents/` | Independent reviewer subagents (read-only). | — |
| `.claude/settings.json` | Hooks that enforce rules deterministically (§4). | — |
| `docs/learnings/` | One short entry per lesson, with a link to the PR or comment that motivated it. | append-only, curated |

**Spec location:** Markdown in the repo, reviewed as a PR, is my recommendation over a shared doc. Line-by-line PR comments are the discussion. The spec is versioned with the code and read by every session and Action. Your comments feed the learning loop. A shared doc is friendlier for non-developers but sits outside the repo.

## 3. Human gates

| Gate | You review | Signed off by |
|---|---|---|
| **G0 Process** | This document (its own PR), then the PR that adds `CLAUDE.md`, skills, agents, hooks and the PR template | merging each PR |
| **G1 Spec** | `docs/spec.md`: scope, users, tool contracts, acceptance criteria. Discussed in PR comments; I propose wording, you decide. | merging the spec PR |
| **G2 Evals + plan** | The eval questions and expected answers (your domain knowledge counts most here: are these the questions users ask, and are the answers right?), plus the milestone/task plan | merging the evals PR |
| **G3 Each implementation PR** | Intent and behaviour. Each PR carries evidence: commands run with their output, eval report vs baseline, reviewer-subagent findings, criteria covered | merging (you only) |
| **G4 Release** | npm publish, hosted deployment | explicit approval |
| **Instruction changes** | Any edit to `CLAUDE.md`, `.claude/**`, `docs/spec.md` or `evals/` arrives as its own small PR labelled `instructions` | merging |

*[judgment]* Practitioners report that long agent-generated specs are tedious to review, so G1 and G2 documents stay short, and G2 is where your review adds the most value.

## 4. Deterministic guardrails (hooks and CI, not prose)

Rules that must never be broken are enforced by tooling, because instructions in prose can be ignored.

- **Stop hook:** runs `npm run check` (typecheck, lint, tests). If it fails, the agent can't finish and the failure output is fed back to it. Includes a loop guard.
- **SessionStart hook:** installs dependencies in cloud sessions when the lockfile has changed.
- **PreToolUse hooks:** block `git push` to `main`, force pushes and `npm publish`.
- **CI on every PR:**
  - typecheck, lint, unit tests on recorded fixtures, build
  - MCP Inspector CLI: `tools/list --strict` schema check, and a `tools/call` smoke test against fixtures
- **Scheduled CI (weekly):** live-API drift check (GRCh38 results can change without notice).
- **Branch protection + CODEOWNERS** on `CLAUDE.md`, `.claude/**`, `docs/spec.md` and `evals/`, requiring your review. This needs repo-admin settings, which you set.

## 5. Skills (in `.claude/skills/`)

**Work skills**
- **`milestone`:** the standard loop for each milestone.
  1. Plan tasks from criterion IDs.
  2. Write tests and evals first.
  3. Implement.
  4. Run `npm run check`.
  5. Run evals.
  6. Run reviewer subagent.
  7. Open a draft PR with evidence.
  8. Subscribe to PR activity and fix CI and review comments.
- **`eval-run`:** runs the eval harness, compares with the baseline, writes a report for the PR.
- **`eval-author`:** turns a failure (bug, wrong answer, review comment) into a new eval or regression test. Rule: every bug becomes a test or an eval.
- **`record-fixtures`:** re-records API fixtures through the real client.

**Self-improvement skills**
- **`retro`** (the "compound" step, after each PR's review round):
  - It collects review comments from trusted reviewers only, CI failures, and the agent's own mistakes.
  - It classifies each one: one-off, a candidate for automation (test, lint rule, hook — preferred), or an instruction.
  - It proposes **small, itemized edits** with provenance links, as an `instructions` PR plus a `docs/learnings/` entry.
  - It never merges.
  - It never rewrites a whole file. Incremental edits avoid what the research calls "context collapse."
- **`prune-instructions`** (every ~5 PRs or monthly): checks `CLAUDE.md`, rules and skills against the size budget, and looks for duplicates, contradictions and stale rules. It proposes deletions and consolidations as a PR. It uses `/doctor prompt-audit` where available.
- **`spec-sync`:** compares the implementation to the acceptance criteria and reports drift. It proposes spec amendments as a PR and never changes the spec silently.

**Subagent:** `spec-reviewer` has read-only tools. It sees the diff and `docs/spec.md` but not how the code was written, and reports correctness against the spec. It is told to skip style, so it doesn't invent findings.

**Evals for the self-improvement skills:**
- `retro` and `prune-instructions` get their own eval cases, run with `claude plugin eval`. This needs a small `plugin.json` so the skills folder counts as an evaluable plugin.
- The cases are fixture PR threads with expected outcomes:
  - It cites the source comment.
  - It proposes a test where one fits rather than prose.
  - It ignores a comment from a non-allowlisted user.
  - It ignores an embedded prompt-injection attempt.
  - It stays within the size budget.

## 6. Evals for the MCP server

- **Format:** 15–20 independent, read-only, realistic questions to start, each with one verifiable answer that won't drift, checked by string match. Examples: "What protein change does 7:g.140453136A>T cause on the MSK transcript?" → `p.V600E`; "On GRCh38, which transcript reports BRAF V600E as V600E?" → `ENST00000646891`. Includes multi-step tasks, and is modeled on Anthropic's `mcp-builder` evaluation format.
- **Harness:** an MCP client starts the stdio server, lists its tools and drives them with the Claude API in an agent loop. The API's MCP connector only reaches remote HTTPS servers, so for stdio we run our own loop.
- **Metrics:**
  - accuracy
  - tool calls per task
  - tokens
  - tool errors (frequent invalid-parameter errors point to an unclear tool description)
  - latency
  - the agent's own feedback on the tools
- **Tiers:**
  - On every PR: fixture-based tests and a small regression set.
  - Nightly or weekly: the full set against the live API, with several trials and a holdout set to catch overfitting.
  - Saturated capability tasks graduate to the regression set.
- **Where evals run:** until there's a CI secret, the agent runs them in its cloud session and attaches the report to the PR. Moving them into CI needs an API key stored as a repo secret, which is your decision (§8).

## 7. Learning loop and safety

- **Earned rules only:** a rule is added when a mistake repeats, a review catches something the agent should have known, or you repeat a correction.
- **Order of preference:** automation (test, lint, hook), then a path-scoped rule, then `CLAUDE.md`.
- **Provenance:** every rule links to the PR or comment it came from, so it can be audited and pruned.
- **Untrusted input:** issue and PR comments are untrusted and can carry prompt injection. Only comments from an **allowlist of trusted reviewers** are distilled into instructions. Others are flagged to you.
- **Only humans merge instruction changes**, and CODEOWNERS enforces it.
- **Signals tracked per milestone**, to see whether the loop works:
  - review comments per PR
  - CI fix rounds per PR
  - repeated mistakes (a learning hit twice)
  - eval pass-rate trend
  - `CLAUDE.md` size

## 8. Decisions for you

1. Spec as repo Markdown reviewed in a PR (recommended) or as a shared document.
2. Trusted reviewers for the learning loop: just you, or named maintainers too.
3. Branch protection and CODEOWNERS on `main`. This is your admin setting; I'd draft the CODEOWNERS file.
4. An Anthropic API key (or Claude OAuth token) as a repo secret. This would enable CI evals and, optionally, the Claude GitHub Action, which answers `@claude` mentions in issues and PRs without a live session and runs scheduled jobs. Without it, everything runs from cloud sessions like this one.

## 9. Bootstrapping order

1. Clean slate: the uncommitted spike code was discarded; findings stay in issue #1.
2. **G0 — process:** this document (PR 1), then the scaffolding PR: `CLAUDE.md`, skills, `spec-reviewer` agent, hooks, PR template, draft CODEOWNERS.
3. **G1 PR — spec:** `docs/spec.md` rewritten as requirements with acceptance criteria. I interview you one question at a time to close gaps, then we discuss in the PR.
4. **G2 PR — evals + plan.**
5. Implementation milestones (G3), each followed by a `retro`.
6. Issue #1 becomes a short tracker linking to these.

## 10. Caveats

- **Repo hooks may not load everywhere.** The docs say a cloud thread inside a Claude *project* starts without repo hooks, so I'll check this session type once the hooks exist. CI remains the backstop either way.
- **Unconfirmed:** a few details (the Stop-hook loop-guard field, the full `plugin eval` grader list) weren't confirmed in the docs. I'll verify them when building.

## Sources

- Claude Code docs: memory/CLAUDE.md, skills, subagents, hooks, GitHub Actions, plugin evals, headless, cloud environments, best practices — code.claude.com/docs/en/{memory, skills, sub-agents, hooks, github-actions, plugin-evals, headless, cloud-environments, best-practices}
- Anthropic engineering: "Writing effective tools for agents"; "Demystifying evals for AI agents"; `mcp-builder` skill evaluation guide (github.com/anthropics/skills)
- MCP Inspector CLI — modelcontextprotocol.io
- GitHub Spec Kit (github.blog); Kiro specs (kiro.dev); Böckeler, "Exploring SDD tools" (martinfowler.com)
- Every, "Compound engineering" guide and plugin; ACE (arXiv 2510.04618) on incremental context updates
- Willison, "The lethal trifecta" and the GitHub MCP exploit write-up
