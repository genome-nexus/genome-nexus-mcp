# genome-nexus-mcp — Development Process

Status: **proposal under review (gate G0), revision 4.** Comment inline on the PR; merging it means the process is approved. Nothing described here exists yet: the scaffolding (`CLAUDE.md`, skills, reviewer agent, hooks, PR template) follows in a separate PR once this is agreed. Recommendations marked *[judgment]* are the author's rather than taken from a source. Tracking issue: #1.

## 1. Goals

1. **The maintainer reviews intent at a few gates; the agent does everything else.**
2. **Evals are the executable form of the spec.**
3. **Mistakes and review feedback become durable improvements**, preferably tests or hooks, otherwise instructions.
4. **Everything the agent learns lives in the repo.** Cloud sessions don't share personal or auto memory, so the repo is the only place learning survives between sessions.

## 2. Artifacts

All of these live in the repo and change only through PRs.

| Artifact | What it is |
|---|---|
| `docs/spec.md` | What and why: users, scope, tools, and **numbered acceptance criteria** in EARS style ("WHEN the input is a gene + protein change THE SERVER SHALL …"). Kept short. |
| `docs/plan.md` | How: architecture, milestones, tasks; each task references criterion IDs. Kept short. |
| `evals/` | Eval tasks derived from the acceptance criteria, the harness, and a baseline report (§8). |
| `CLAUDE.md` | Project instructions: commands, conventions, guardrails, pointers to skills and docs. **Under 200 lines.** |
| `.claude/rules/*.md` | Path-scoped rules (e.g. only for `src/tools/**`), loaded only when matching files are touched. |
| `.claude/skills/` | Three procedures: `milestone`, `eval-run`, `retro` (§7). |
| `.claude/agents/spec-reviewer.md` | Read-only reviewer subagent (§7). |
| `.claude/settings.json` | Stop and SessionStart hooks (§5). |
| `.claude/trusted-reviewers` | GitHub logins whose comments the agent may act on (§6). A file, because the collaborator API is not readable from cloud sessions. |
| `.github/pull_request_template.md` | Linked issue; criteria covered; commands run with output; eval report vs baseline; evidence for any claimed improvement; behaviour diff (§5); reviewer findings; changed expected answers; instruction changes. |
| `docs/learnings/` | One short entry per lesson, linked to the PR or comment that motivated it, plus the signals table from each retro (§9). |

**Spec location** *[judgment]*: Markdown in the repo, reviewed as a PR, rather than a shared document. Line-by-line PR comments are the discussion. The spec is versioned with the code and read by every session. A shared document is friendlier for non-developers but sits outside the repo.

## 3. Issues and pull requests

- **Every PR links an issue:** `Closes #N` or `Part of #N`. Exceptions are trivial mechanical PRs (typo, dependency bump) and instruction PRs from `retro`, which link the PR or comment they came from instead.
- **Issue #1 is the tracker,** with one sub-issue per gate and milestone (G0, G1, G2, M2, M3, …).
- **The agent starts work only on issues opened by, or labelled `ready` by, a trusted reviewer.** The repo is public, so an issue's existence is never an instruction.
- **The agent opens draft PRs and never merges.** Only the maintainer merges.
- **Commits carry a real author identity** plus a co-author trailer for the agent. No anonymous or placeholder identities, which would break provenance.
- **One long-lived branch (`main`).** No parallel release branches to keep in sync.

## 4. Human gates

| Gate | The maintainer reviews | Signed off by |
|---|---|---|
| **G0 Process** | This document, then the scaffolding PR | merging each PR |
| **G1 Spec** | `docs/spec.md`: scope, users, tool contracts, acceptance criteria. The agent proposes wording; the maintainer decides. | merging the spec PR |
| **G2 Evals + plan** | Eval questions and expected answers (domain review matters most here), plus the plan | merging the evals PR |
| **G3 Each implementation PR** | Intent and behaviour, with the evidence the PR template asks for | merging |
| **G4 Release or deployment** | Any npm publish or deployment, as the plan sequences them | explicit approval |

- **Instruction changes:** edits to `CLAUDE.md` or `.claude/**` always come as their own small PR.
- **Evals may change inside implementation PRs.** Any change to an existing **expected answer** must be listed in the PR description. The behaviour diff (§5) enforces this mechanically.
- **Evidence before merge:** a PR that claims a quality or performance gain carries eval or benchmark results showing it. Unmeasured "improvements" are not merged.
- **Small PRs:** a soft cap of about 400 changed lines, excluding fixtures and lockfiles. Larger PRs are split, or the description explains why not.

*[judgment]* Long agent-written specs are tedious to review, so G1 and G2 documents stay short. G2 is where the maintainer's review adds the most value.

## 5. Guardrails

**Repository settings (set by the maintainer)**
- One ruleset on `main`:
  - require a pull request
  - require status checks, once CI exists
  - block force pushes and deletion
  - **require no approvals**

  The maintainer's merge is the approval. PRs from cloud sessions are authored under the maintainer's own GitHub account, and GitHub doesn't allow approving your own PR, so a required-approval rule could never be satisfied. CODEOWNERS is deferred until there is a second maintainer.
- **The agent never changes repository settings** (rulesets, protection, secrets, collaborators), never merges, and never publishes packages, even though its GitHub token has admin rights.

**Hooks (`.claude/settings.json`)**
- **Stop hook:** runs `npm run check` (typecheck, lint, tests) when files under `src/` or `test/` changed. On failure it blocks finishing and feeds the output back to the agent. It respects the `stop_hook_active` loop guard; Claude Code also caps consecutive continuations.
- **SessionStart hook:** installs dependencies when the lockfile has changed.
- **Where hooks load:** repo hooks load only in a cloud session with **one** repository that is not a thread inside a Claude project. Development sessions therefore attach only this repo. At session start the agent checks that the hooks are active; if they aren't, it runs the checks by hand and says so in the PR.

**CI on every PR**
- typecheck, lint, unit tests on recorded fixtures, build. Every check that is configured runs in CI.
- **No silent skips:** a test that cannot run fails, or its skip is reported in the CI summary.
- MCP Inspector CLI: `tools/list --strict` (schema portability) and a `tools/call` smoke test against fixtures
- **Behaviour diff:** snapshot `tools/list` (names, descriptions, schemas) and the outputs of a fixed set of tool calls on fixtures, and diff them against the last release (against `main` until a release exists). Any difference fails the check unless the PR has the `behavior-change` label, in which case the diff is posted as a report.
- **Consistency tests**, so docs can't drift from code:
  - every path named in `CLAUDE.md` and the skills exists
  - every configuration variable is documented in the README
  - every error code is documented
  - server instructions and tool descriptions name only tools that exist
- **File-size budget:** a source file over about 400 lines fails a check unless it is listed as an explicit exception.

**Weekly live check** (scheduled workflow)
- Re-runs a small set against the live API. Any drift opens an issue for the maintainer.
- GitHub disables schedules in public repos after 60 days without activity; the tracker issue notes when it was last re-enabled.

## 6. Untrusted input

The repo is public, so anyone can comment on its issues and PRs, and comments can carry prompt injection.

- The agent acts only on **CI results** and on comments from logins in `.claude/trusted-reviewers`.
- Any other comment is quoted to the maintainer and not acted on.
- Only trusted reviewers' comments are distilled into instructions (§9).

This section covers the development workflow. How the server itself handles untrusted input (tool arguments from calling agents, and upstream API data that flows back into their context) is a product requirement and belongs in the spec's security section.

## 7. Skills and reviewer agent

**`milestone`** — the standard loop for each milestone:
1. Confirm the issue is trusted (§3); plan tasks from criterion IDs.
2. Write tests and evals first.
3. Implement.
4. Run `npm run check`.
5. Run `eval-run`.
6. Run `spec-reviewer`.
7. Open a draft PR with the template's evidence.
8. Subscribe to PR activity; fix CI failures and act on trusted reviewers' comments (§6).

Rule: every bug becomes a test or an eval.

**`eval-run`** — runs the eval harness, compares with the baseline, and writes the report for the PR.

**`retro`** — the "compound" step, run after each PR's review round. Checklist:
1. **Collect:** trusted reviewers' comments, CI failures, the agent's own mistakes.
2. **Classify each:** one-off; automate it (test, lint rule, hook — preferred); or instruction (path-scoped rule first, then `CLAUDE.md`).
3. **Propose small, itemized edits** with provenance links, as an instruction PR plus a `docs/learnings/` entry. Never rewrite a whole file.
4. **Prune:** check the size budget, duplicates, contradictions and stale rules; propose deletions. Use `/doctor prompt-audit` where available. This covers the agent's instructions (`CLAUDE.md`, rules, skills) **and the product's prompts** (server instructions, tool descriptions), which also grow by accretion.
5. **Spec drift:** compare the implementation with the acceptance criteria; propose spec amendments as a PR, never silently.
6. **Record the signals** (§9).

**`spec-reviewer` subagent** — read-only tools. It sees the diff and `docs/spec.md` but not how the code was written, and reports correctness against the spec. It is told to skip style.

**Deferred:** evals for `retro` itself, with `claude plugin eval`, once `retro` has run about three times and produced real threads to use as test cases. Notes for then:
- The skills folder probably needs a `.claude-plugin/plugin.json`.
- Use `--eval-dir` so it doesn't collide with the server's `evals/`.
- Cases run isolated, so PR threads must be supplied as files.
- Each case runs several times with and without the skill, at real model cost.

## 8. Evals for the MCP server

- **Tasks:** 15–20 independent, read-only, realistic questions, including multi-step ones, modeled on Anthropic's `mcp-builder` evaluation format. Each has one answer checkable by string match, e.g. "What protein change does 7:g.140453136A>T cause on the MSK transcript?" → `p.V600E`.
- **Stability:** questions whose answers depend on live data that can change belong to the weekly live tier, not the per-PR tier. For example, the GRCh38 instance takes VEP results live from Ensembl, which can change without notice.
- **Harness:** headless Claude Code (`claude -p --mcp-config`) with the server configured as an MCP server, so no custom agent loop is needed. A custom loop on the Messages API is the fallback; the API's MCP connector only reaches remote servers.
- **Metrics:**
  - accuracy
  - tool calls per task
  - tokens
  - tool errors (frequent invalid-parameter errors point to an unclear tool description)
  - latency
  - the agent's own feedback on the tools
- **v1 tiers:**
  - Every PR: fixture-based tests in CI, and the eval set run by the agent in its session, with the report attached to the PR.
  - Weekly: the live set.
  - Multiple trials, a holdout set and "graduating" saturated tasks are deferred. A holdout can't be hidden in a public repo the agent reads.
- **Comparisons:** results are compared against the last release's baseline, not absolute scores. A comparison is refused when the model, the question set, or the hash of the tool descriptions and server instructions differs, so like is compared with like.
- **Small model:** at least one run per milestone uses a small model, because unclear tool descriptions hurt weak models most.
- **Credentials:** running evals in CI needs an Anthropic API key or Claude OAuth token stored as a repo secret (§10).

## 9. Learning loop

- **Earned rules only:** a rule is added when a mistake repeats, a review catches something the agent should have known, or the maintainer repeats a correction.
- **Order of preference:** automation (test, lint, hook), then a path-scoped rule, then `CLAUDE.md`.
- **Provenance:** every rule links to the PR or comment it came from, so it can be audited and pruned.
- **Signals**, recorded as a table in each retro's learnings entry:
  - review comments per PR
  - CI fix rounds per PR
  - repeated mistakes (a learning hit twice)
  - eval pass rate
  - `CLAUDE.md` line count

## 10. Decisions for the maintainer

Please answer one per PR comment; the document is updated before merge.

**Before G0 merges**
1. **Trusted reviewers:** just the maintainer, or named maintainers too.
2. **Ruleset on `main`** (§5): set by the maintainer; the agent can supply the exact settings.

**Before G1**
3. **Spec location:** repo Markdown in a PR (recommended) or a shared document.

**Before G2**
4. **Eval credentials and budget:** whether to add an Anthropic API key or Claude OAuth token as a repo secret (which enables CI evals and, optionally, the `@claude` GitHub Action), and a monthly spend ceiling.

Product questions, such as the npm package name and whether and where to run a hosted instance, are open questions for the spec (G1), not for this process.

## 11. Bootstrapping order

1. Done: the uncommitted spike code was discarded; findings remain in #1.
2. **G0:** this document (PR 1), then the scaffolding PR (`CLAUDE.md`, three skills, `spec-reviewer`, hooks, PR template, trusted-reviewers file).
3. **G1:** `docs/spec.md` rewritten as acceptance criteria. The agent interviews the maintainer one question at a time, then discussion continues in the PR.
4. **G2:** evals and plan.
5. Implementation milestones (G3), each followed by `retro`, and releases (G4) in the order the plan sets.

## 12. To confirm when building

- The Stop-hook loop-guard field and continuation cap, which were read from a summarized part of the hooks documentation.
- Whether `claude plugin eval` needs a manifest in `.claude/skills/`.

## Sources

- Claude Code docs: memory/CLAUDE.md, skills, subagents, hooks, GitHub Actions, plugin evals, headless, cloud environments, best practices — code.claude.com/docs/en/{memory, skills, sub-agents, hooks, github-actions, plugin-evals, headless, cloud-environments, best-practices}
- Anthropic engineering: "Writing effective tools for agents"; "Demystifying evals for AI agents"; `mcp-builder` skill evaluation guide (github.com/anthropics/skills)
- MCP Inspector CLI (github.com/modelcontextprotocol/inspector); Claude API MCP connector (platform.claude.com)
- GitHub Spec Kit (github.blog); Kiro specs (kiro.dev); Böckeler, "Exploring SDD tools" (martinfowler.com)
- Every, "Compound engineering"; ACE (arXiv 2510.04618) on incremental context updates
- Willison, "The lethal trifecta" and the GitHub MCP exploit write-up
- Lessons from cBioPortal/cbioportal-mcp (commit 84713b7 and history): behaviour-diff CI with a `mcp-behavior-change` label; doc-consistency tests; features rolled back for lack of benchmarks (f336211, b3b1339, d4178d5, 85d324d); prompt accretion; a stale agent guide
