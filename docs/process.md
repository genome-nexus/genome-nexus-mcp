# genome-nexus-mcp — Development Process

Status: **proposal under review (gate G0), revision 6.** Comment inline on the PR; merging it means the process is approved. Nothing described here exists yet: the scaffolding (`CLAUDE.md`, skills, reviewer agent, hooks, PR template, CI) follows in a separate PR once this is agreed. Recommendations marked *[judgment]* are the author's rather than taken from a source. Tracking issue: #1.

**Maintainers** are the Genome Nexus maintainers. Their GitHub logins are listed in `.claude/trusted-reviewers` (§6).

## 1. Goals

1. **Maintainers review intent at a few gates; the agent does everything else.**
2. **Evals are the executable form of the spec.**
3. **Mistakes and review feedback become durable improvements**, preferably tests or hooks, otherwise instructions.
4. **Everything the agent learns lives in the repo.** Cloud sessions don't share personal or auto memory, so the repo is the only place learning survives between sessions.

## 2. Artifacts

All of these live in the repo and change only through PRs.

| Artifact | What it is |
|---|---|
| `docs/spec.md` | What and why: users, scope, tools, and **numbered acceptance criteria** in EARS style ("WHEN the input is a gene + protein change THE SERVER SHALL …"). Kept short. |
| `docs/plan.md` | How: architecture, milestones, tasks; each task references criterion IDs. Kept short. |
| `evals/` | Eval tasks derived from the acceptance criteria, and the harness (§8). |
| `test/behavior/` | Committed snapshots of the server's tool list and of fixed tool calls on fixtures (§5). |
| `CLAUDE.md` | Project instructions: commands, conventions, guardrails, pointers to skills and docs. **Under 200 lines.** |
| `.claude/rules/*.md` | Path-scoped rules (e.g. only for `src/tools/**`), loaded only when matching files are touched. |
| `.claude/skills/` | Three procedures: `milestone`, `eval-run`, `retro` (§7). |
| `.claude/agents/spec-reviewer.md` | Read-only reviewer subagent (§7). |
| `.claude/settings.json` | PreToolUse guard, Stop and SessionStart hooks (§5). |
| `.claude/trusted-reviewers` | Maintainers' GitHub logins (§6). A file, because the collaborator API is not readable from cloud sessions. |
| `.github/workflows/` | CI on every PR and the weekly live check (§5). |
| `.github/pull_request_template.md` | Linked issue; criteria covered; commands run with output; eval report (§8); evidence for any claimed improvement; snapshot changes; reviewer findings; changed expected answers; instruction changes; lessons (§7). |
| `docs/learnings/` | One entry per retro: the lessons kept, each linked to the PR or comment that motivated it, and the signals table (§9). |

## 3. Issues and pull requests

- **Every PR links an issue:** `Closes #N` or `Part of #N`. Exceptions are trivial mechanical PRs (typo, dependency bump) and instruction PRs from `retro`, which link the PR or comment they came from instead.
- **Issue #1 is the tracker,** with one sub-issue per gate and per milestone in the plan.
- **The agent starts work only on a `ready` issue** (§6). The repo is public, so an issue's existence is never an instruction.
- **The agent works only on its own `claude/*` branches** and opens draft PRs. It never merges; only a maintainer merges. External contributors' PRs are for maintainers to handle.
- **Commits carry a real author identity** plus a co-author trailer for the agent. No anonymous or placeholder identities, which would break provenance.
- **One long-lived branch (`main`).** No parallel release branches to keep in sync.

## 4. Human gates

| Gate | Maintainers review | Signed off by |
|---|---|---|
| **G0 Process** | This document, then the scaffolding PR | merging each PR |
| **G1 Spec** | `docs/spec.md`: scope, users, tool contracts, acceptance criteria. The agent proposes wording; maintainers decide. | merging the spec PR |
| **G2 Evals + plan** | Eval questions and expected answers (domain review matters most here), plus the plan | merging the evals PR |
| **G3 Each implementation PR** | Intent and behaviour, with the evidence the PR template asks for | merging |
| **G4 Release or deployment** | Any npm publish or deployment, as the plan sequences them | explicit approval |

- **Instruction changes:** edits to `CLAUDE.md` or `.claude/**` always come as their own small PR. Edits to the product's prompts (server instructions, tool descriptions) change behaviour, so they come as implementation PRs with the eval comparison (§8).
- **Evals may change inside implementation PRs.** Any change to an existing **expected answer** is listed in its own PR template section, and `spec-reviewer` flags any it finds unlisted.
- **Evidence before merge:** a PR that claims a quality or performance gain carries eval or benchmark results showing it. Unmeasured "improvements" are not merged.
- **Small PRs:** a soft cap of about 400 changed lines, excluding fixtures, snapshots, eval data, generated code and lockfiles. Larger PRs are split, or the description explains why not.

## 5. Guardrails

**What the agent never does**, even though its GitHub token has admin rights: change repository settings (rulesets, protection, secrets, collaborators, webhooks), merge, push to `main`, force-push, delete branches, publish packages or releases, or add the `ready` label. `CLAUDE.md` states these rules, because hooks don't load in every session.

**Guard (PreToolUse hook)**, an allowlist rather than a list of blocked commands. Allowed: read-only `gh api` calls; creating and editing issues, PRs and comments, and adding labels other than `ready`; non-force pushes to the agent's own `claude/*` branches. Every other `gh` command, `gh api` write and `git push` is blocked, as is `npm publish`. It matches command patterns, so it is a speed bump against mistakes and injection, not a security boundary.

**Ruleset on `main`**, set by maintainers before the scaffolding PR merges (that PR adds CI):
- require a pull request
- require status checks
- block force pushes and deletion
- **require no approvals:** the merge is the approval. Cloud-session PRs are authored under a maintainer's own account, and GitHub doesn't allow approving your own PR. CODEOWNERS waits until a second maintainer works on the repo.

The ruleset stops direct pushes but not merges: the agent acts as a maintainer's account, so "never merges" rests on the guard and `CLAUDE.md`.

**Hooks (`.claude/settings.json`)**
- **PreToolUse guard:** as above.
- **Stop hook:** runs `npm run check` when files under `src/` or `test/` changed since its last passing run. On failure it blocks finishing and feeds the output back to the agent. It respects the documented loop guard so it can't block forever (§12).
- **SessionStart hook:** installs dependencies when the lockfile has changed, and prints a fixed sentinel line.
- **Where hooks load:** repo hooks load only in a cloud session with **one** repository that is not a thread inside a Claude project. Development sessions therefore attach only this repo. If the sentinel is missing at session start, hooks are off: the agent follows the `CLAUDE.md` rules, runs the checks by hand, and says so in the PR.

**CI on every PR**
- Everything in `npm run check` (typecheck, lint, unit tests on recorded fixtures) plus the build. Evals run in the agent's session, not CI, until the credentials decision (§10).
- **Workflow security:** triggers use `pull_request`, never `pull_request_target`; default `permissions: contents: read`, widened per job only where needed (the weekly check needs `issues: write`).
- **No silent skips:** lint forbids `.skip` and `.only` in tests, and CI fails if the test runner reports any skipped test.
- MCP Inspector CLI: `tools/list --strict` (schema portability) and a `tools/call` smoke test against fixtures.
- **Behaviour snapshots:** CI regenerates `test/behavior/` (tool names, descriptions and schemas, and the outputs of a fixed set of tool calls on fixtures) and fails on any difference from the committed files. A PR that changes behaviour on purpose updates the snapshots, so the PR diff is the behaviour report maintainers review.
- **Consistency tests**, so docs can't drift from code: every path named in `CLAUDE.md` and the skills exists; server instructions and tool descriptions name only tools that exist.
- **File size:** ESLint `max-lines` (about 400) on hand-written `src/**`; an exception is an inline disable comment with a reason.

**Weekly live check** (scheduled workflow): a script calls the tools directly against the live API, with no model and no Anthropic key, and opens an issue on any drift.

## 6. Untrusted input

The repo is public, so anyone can comment on its issues and PRs, and comments can carry prompt injection. The agent also posts and labels under a maintainer's account, so its own actions would otherwise look trusted.

- The agent acts only on **CI results** and on **comments by maintainers**. Anything else is quoted to maintainers and not acted on.
- **Who is a maintainer:** the login is in `.claude/trusted-reviewers` as read from `main` (`git show origin/main:.claude/trusted-reviewers`), never from a PR branch, so a PR can't change its own trust list. **And** the REST field `author_association` is OWNER, MEMBER or COLLABORATOR. If the two disagree, the comment is quoted to maintainers and not acted on.
- **Before the file is on `main`**, the agent acts only on instructions given in the session itself, not on GitHub comments. The scaffolding PR proposes the logins for maintainers to confirm.
- **The agent's own text is never an instruction.** Everything the agent posts ends with one of these lines:
  - `_Generated by [Claude Code](https://claude.ai/code)_` (comments)
  - `🤖 Generated with [Claude Code](https://claude.com/claude-code)` (PR descriptions)

  A comment or body whose last non-empty line is one of these, not inside a `>` quote, is the agent's and is ignored as input. A quote-reply that copies the footer still counts as the maintainer's. A maintainer who drafts a request with Claude Code elsewhere removes the footer.
- **`ready`:** an issue counts as `ready` only when a maintainer has added the label; the agent never adds it. On issues a maintainer didn't write, the issue text is data: the agent acts only on a maintainer's comment that states the task, because the author can edit the body after labelling.
- Only maintainers' comments are distilled into instructions (§9).

This section covers the development workflow. How the server itself handles untrusted input (tool arguments from calling agents, and upstream API data that flows back into their context) is a product requirement and belongs in the spec's security section.

## 7. Skills and reviewer agent

**`milestone`** — the standard loop for each milestone:
1. Confirm the issue is `ready` (§6); plan tasks from criterion IDs.
2. Write tests and evals first.
3. Implement.
4. Run `npm run check`.
5. Run `eval-run`.
6. Run `spec-reviewer`.
7. Open a draft PR with the template's evidence.
8. Subscribe to PR activity; fix CI failures and act on maintainers' comments (§6).
9. **Lessons:** before the PR is ready, note in its "Lessons" section any mistake of its own that GitHub doesn't show (a wrong assumption, a dead end, a check it skipped).

Rule: every bug becomes a test or an eval.

**`eval-run`** — runs the eval comparison and writes the report for the PR (§8).

**`retro`** — the "compound" step, run once per milestone over that milestone's PRs. Checklist:
1. **Collect:** the PRs' "Lessons" sections, maintainers' comments, CI failures.
2. **Classify each:** one-off; automate it (test, lint rule, hook — preferred); or instruction (path-scoped rule first, then `CLAUDE.md`).
3. **Propose small, itemized edits** with provenance links, as an instruction PR with a `docs/learnings/` entry. Never rewrite a whole file.
4. **Prune:** keep `CLAUDE.md` under 200 lines; remove duplicates, contradictions and stale rules in `CLAUDE.md`, rules and skills. Accretion in the product's prompts (server instructions, tool descriptions) is proposed as an implementation PR (§4).
5. **Spec drift:** compare the implementation with the acceptance criteria; propose spec amendments as a PR, never silently.
6. **Record the signals** (§9).

**`spec-reviewer` subagent** — read-only tools. It sees the diff and `docs/spec.md` but not how the code was written, and reports correctness against the spec and any unlisted change to an expected eval answer. It is told to skip style.

Evals for `retro` itself are deferred; notes are in #1.

## 8. Evals for the MCP server

- **Tasks:** 15–20 independent, read-only, realistic questions, including multi-step ones, modeled on Anthropic's `mcp-builder` evaluation format. Each has one answer checkable by string match, e.g. "What protein change does 7:g.140453136A>T cause on the MSK transcript?" → `p.V600E`.
- **Stability:** questions whose answers depend on live data that can change belong to the weekly live tier, not the per-PR tier. For example, the GRCh38 instance takes VEP results live from Ensembl, which can change without notice.
- **Harness:** headless Claude Code (`claude -p`) with only the server configured as an MCP server, run from an empty working directory with project settings off, so the eval agent doesn't load this repo's `CLAUDE.md`, skills or hooks (§12). A custom loop on the Messages API is the fallback; the API's MCP connector only reaches remote servers.
- **Metrics:** accuracy, tool calls per task, and tool errors (frequent invalid-parameter errors point to an unclear tool description).
- **Comparison:** each report runs the PR head's question set against the server built from `main` and from the PR head, with the same model in the same session. It records the model and hashes of the question set and of the tool descriptions and server instructions. New questions and questions with changed expected answers are reported separately.
- **Small model:** when a PR changes tool descriptions or server instructions, one run uses a small model, because unclear descriptions hurt weak models most.
- **v1 tiers:** every PR gets fixture-based tests in CI and the eval comparison from the agent's session. Multiple trials, a holdout set and "graduating" saturated tasks are deferred. A holdout can't be hidden in a public repo the agent reads.
- **Credentials:** running evals in CI needs an Anthropic API key or Claude OAuth token stored as a repo secret (§10).

## 9. Learning loop

- **Earned rules only:** a rule is added when a mistake repeats, a review catches something the agent should have known, or a maintainer repeats a correction.
- **Order of preference:** automation (test, lint, hook), then a path-scoped rule, then `CLAUDE.md`.
- **Provenance:** every rule links to the PR or comment it came from, so it can be audited and pruned.
- **Signals**, recorded as a table in each retro's learnings entry:
  - review comments per PR
  - CI fix rounds per PR
  - repeated mistakes (a learning hit twice)
  - eval pass rate
  - `CLAUDE.md` line count

## 10. Decisions

**Made**
- **Trusted reviewers:** all maintainers (§6).
- **Ruleset on `main`:** later; set before the scaffolding PR merges (§5).

**Open, in order**
1. **Spec location** (before G1): repo Markdown in a PR (recommended) or a shared document. *[judgment]* PR line comments are the discussion, and the spec is versioned with the code and read by every session; a shared document is friendlier for non-developers but sits outside the repo.
2. **Eval credentials and budget** (before G2): whether to add an Anthropic API key or Claude OAuth token as a repo secret (which enables CI evals and, optionally, the `@claude` GitHub Action), and a monthly spend ceiling.

Product questions, such as the npm package name and whether and where to run a hosted instance, are open questions for the spec (G1), not for this process.

## 11. Bootstrapping order

1. Done: the uncommitted spike code was discarded; findings remain in #1.
2. **G0:** this document, then the scaffolding PR: `CLAUDE.md`, three skills, `spec-reviewer`, hooks including the guard, PR template, the trusted-reviewers file with proposed logins, CI workflow, and tooling the agent picks (Node version, test runner, linter). Maintainers set the ruleset before it merges.
3. **G1:** `docs/spec.md` rewritten as acceptance criteria. The agent interviews maintainers one question at a time, then discussion continues in the PR.
4. **G2:** evals and plan.
5. Implementation milestones (G3), each followed by `retro`, and releases (G4) in the order the plan sets.

## 12. To confirm when building

- The Stop-hook loop-guard field (`stop_hook_active`) and the continuation cap, read from a summarized part of the hooks documentation.
- Whether REST `performed_via_github_app` marks the agent's comments, labels and issues. If it does, it becomes the primary marker of the agent's own text, with the footer as backup.
- The `claude -p` flags that isolate eval runs from project settings (e.g. `--strict-mcp-config`, settings sources), that a nested `claude -p` can authenticate inside a cloud session, and that the session's network allows the Genome Nexus API hosts.
- Whether `/doctor prompt-audit` exists, for `retro`'s prune step.

## Sources

- Claude Code docs: memory/CLAUDE.md, skills, subagents, hooks, GitHub Actions, plugin evals, headless, cloud environments, best practices — code.claude.com/docs/en/{memory, skills, sub-agents, hooks, github-actions, plugin-evals, headless, cloud-environments, best-practices}
- Anthropic engineering: "Writing effective tools for agents"; "Demystifying evals for AI agents"; `mcp-builder` skill evaluation guide (github.com/anthropics/skills)
- MCP Inspector CLI (github.com/modelcontextprotocol/inspector); Claude API MCP connector (platform.claude.com)
- GitHub Spec Kit (github.blog); Kiro specs (kiro.dev); Böckeler, "Exploring SDD tools" (martinfowler.com)
- Every, "Compound engineering"; ACE (arXiv 2510.04618) on incremental context updates
- Willison, "The lethal trifecta" and the GitHub MCP exploit write-up
- Lessons from cBioPortal/cbioportal-mcp (commit 84713b7 and history): behaviour-diff CI (there gated by an `mcp-behavior-change` label; here replaced by committed snapshots); doc-consistency tests; features rolled back for lack of benchmarks (f336211, b3b1339, d4178d5, 85d324d); prompt accretion; a stale agent guide; commits under a placeholder identity
