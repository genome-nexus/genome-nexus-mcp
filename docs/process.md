# genome-nexus-mcp — Development Process

Status: **approved at gate G0** (#2); later changes come as PRs. This document is the design and its reasons, for maintainers. **The rules agents follow in every session are in `AGENTS.md`** (imported by `CLAUDE.md`), so they exist in one place; sections below point to them rather than repeat them. Recommendations marked *[judgment]* are the author's rather than taken from a source. Tracking issue: #1.

**Maintainers** are the Genome Nexus maintainers. Their GitHub logins are listed in `.claude/trusted-reviewers` (added in #4; see Trust in `AGENTS.md`).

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
| `AGENTS.md` | Rules for any coding agent: commands, workflow, never-list, trust, API gotchas. |
| `CLAUDE.md` | Imports `AGENTS.md` and adds Claude Code specifics. Together **under 200 lines.** |
| `.claude/rules/*.md` | Path-scoped rules (e.g. only for `src/tools/**`), loaded only when matching files are touched. |
| `.claude/skills/` | Procedures: `retro` now; `milestone` and `eval-run` with the first code (§7). |
| `.claude/agents/spec-reviewer.md` | Reviewer subagent that doesn't edit the checkout it reviews (§7). |
| `.claude/settings.json`, `.claude/hooks/` | PreToolUse guard (`guard.mjs`), SessionStart sentinel and dependency install (`install-deps.mjs`), and the Stop hook (`stop-check.mjs`), which share one entry-point check (`entry.mjs`); hooks with logic have tests (§5). |
| `.claude/trusted-reviewers` | Maintainers' GitHub logins (§6). A file, because the collaborator API is not readable from cloud sessions. |
| `.github/workflows/` | CI on every PR and the weekly live check (§5). |
| `.github/pull_request_template.md` | Linked issue, and for a bug fix the PR that introduced the bug; what and why; criteria covered; commands run with their results; eval report (§8); evidence for any claimed improvement; snapshot changes; changed expected answers; instruction changes; reviewer findings; assumptions; lessons (§7). |
| `docs/learnings/` | One entry per milestone retro: the lessons kept, each linked to the PR or comment that motivated it, and the signals table (§9). |

## 3. Issues and pull requests

The rules (ready issues, draft PRs, linked issues, merging) are under "How work flows", "Never" and "Trust" in `AGENTS.md`. Design choices behind them:

- **Issue #1 is the tracker,** with one sub-issue per gate and per milestone in the plan.
- **Merging and publishing are a maintainer's call.** The agent does either only when a maintainer asks for that PR or release in the session, because a GitHub comment could be forged or injected.
- **No anonymous commit identities**, for provenance (cbioportal-mcp has 62 commits by `x <x@x>`). Branch commits keep the session's configured identity with a co-author trailer; squash merges record the merging maintainer on `main`. The agent never sets a maintainer's email itself.
- **One long-lived branch (`main`).** No parallel release branches to keep in sync.
- **External contributors' PRs** are for maintainers to handle.

## 4. Human gates

| Gate | Maintainers review | Signed off by |
|---|---|---|
| **G0 Process** | This document, then the scaffolding PR | merging each PR |
| **G1 Spec** | `docs/spec.md`: scope, users, tool contracts, acceptance criteria. The agent proposes wording; maintainers decide. | merging the spec PR |
| **G2 Evals + plan** | Eval questions and expected answers (domain review matters most here), plus the plan | merging the evals PR |
| **G3 Each implementation PR** | Intent and behaviour, with the evidence the PR template asks for | merging |
| **G4 Release or deployment** | Any npm publish or deployment, as the plan sequences them | a maintainer's request in the session |

Rules for PRs at G3 (evidence before claims, small PRs, listing changed expected answers, instruction changes in their own PR) are in `AGENTS.md`. `spec-reviewer` also flags any unlisted change to a check, expected answers included (§7). Changes to the server's own prompts count as behaviour changes and get the eval comparison (§8).

## 5. Guardrails

**What the agent never does** is listed under "Never" in `AGENTS.md`, which every session loads even when hooks don't. Because the token has admin rights, the guard and the ruleset back those rules up where they can.

**Guard (PreToolUse hook)**, an allowlist rather than a list of blocked commands. Allowed: read-only `gh api` calls; creating issues, PRs and comments, and editing or deleting its own (written from this account and carrying an agent footer); adding labels other than `ready`; marking its own PRs ready or draft; resolving review threads; re-running CI; non-force pushes to the agent's own `claude/*` branches. Merges, auto-merge, releases, tags and `npm publish` raise a permission prompt (§3, §12). Every other `gh` command, `gh api` write and `git push` is blocked. Pushes go only to `origin`; adding or changing git remotes, and setting the config keys a bare `git push` takes its target from, are blocked, as are the other ways to push (`git send-pack`, `git http-push`, `git subtree push`). That makes redirecting a push harder but not impossible: known gaps are a push run in another repository (`git -C`, `--git-dir` or a fresh clone), editing `.git/config` without `git config` (by shell redirection, or with the Write and Edit tools, which the hook doesn't see), and other config keys that run a command (`core.pager`, `credential.helper`). The ruleset on `main` is the backstop. `rm`, `unlink` or `rmdir` of a `.git` path is blocked, and so is recursive removal (`rm -r`, `find -delete`, `find -exec rm`) outside the project and the session's scratchpad (a `scratchpad` folder inside a `claude-*` folder in the temp directory), of a git checkout or worktree or a directory holding one, and `find` deletion started at a checkout's root. `rm` through `xargs` or `parallel` is blocked everywhere (#39). Gaps remain: other interpreters and tools (`python -c`, `node -e`, `npx rimraf`, `su -c`), `mv` of a `.git` directory, `git clean`, `rsync --delete`, `find -exec` of commands other than `rm` and shells, a shell script whose `rm` is disguised by quoting, a symlink matched by a glob, and a git checkout that is neither the project nor one of its worktrees, inside a directory or glob being removed. The same allowlist covers GitHub MCP tools whose server name contains "github" in any case: reads (tools named `get_*`, `list_*` or `search_*`; other read tools are denied) pass; a merge asks; file and branch writes pass only to the agent's own `claude/*` branches in the `origin` repository (denied if the guard can't read `origin` as a GitHub repository); creating issues, PRs and comments passes (an issue without the `ready` label); editing an issue passes only for its own agent-written ones and without labels; everything else is denied. A `gh api` write that would pass or ask, and a GitHub MCP issue, comment or PR creation, `update_issue`, merge (its `sha`, title and message) or file write (its commit message, not the file contents), is still denied when a full 40-character commit SHA in its text doesn't resolve in this repository, locally or on GitHub; a SHA marked as another repository's (`owner/repo@sha`, a commit URL or API path into it) is skipped (#75). The text is the command itself and the regular files (up to 1 MB) that `-F key=@file`, `--input`, `$(cat file)`, `` `cat file` `` and `$(< file)` name; a device, FIFO or larger file there is denied, since reading it could crash or hang the guard. Every `git` and `gh` call the guard makes (SHA lookups, the own-post checks, and the origin and worktrees, read once per command, and the current branch, read once per directory) shares a 20-second budget per command (or MCP call), and is killed at its timeout; past it a SHA counts as unresolved, and an edit, a push that needs the current branch, a recursive removal or `find` deletion, and an MCP file write are denied (#99, #101, #107). File-system calls can't be bounded, so a path on a mount that hangs is a known gap. Known gaps are a body read from stdin through a redirect or a pipe from a file, read by another command or form in a substitution (`$(head f)`, `$(jq … f)`, `$(cat f | …)`, `$(cat < f)`, a quoted path with spaces), from a process substitution (`-F body=@<(cat f)`), held in a variable, or in a file the guard can't find, short SHAs, and `git commit` messages. It matches command patterns, so it is a speed bump against mistakes and injection, not a security boundary.

**Ruleset on `main`**, set by maintainers before the scaffolding PR merges:
- require a pull request
- require status checks, once CI exists (with the first code)
- block force pushes and deletion
- **require no approvals:** the merge is the approval. Cloud-session PRs are authored under a maintainer's own account, and GitHub doesn't allow approving your own PR. CODEOWNERS waits until a second maintainer works on the repo.

The ruleset stops direct pushes but not merges: the agent acts as a maintainer's account, so the merge rule rests on the guard and `AGENTS.md`.

**Hooks (`.claude/settings.json`)**
- **PreToolUse guard:** as above.
- **Stop hook:** runs `npm run check` when any file that isn't gitignored or inside a nested repository changed since its last passing run, or when no pass is recorded (e.g. in a fresh clone). On failure it blocks finishing and feeds the output back to the agent. On the documented loop guard's second pass it runs again but only warns, so it can't block forever and a remaining failure is still reported (§12).
- **SessionStart hook:** prints a fixed sentinel line once it has loaded the guard; with the first code it also installs dependencies when the lockfile has changed.
- **Where hooks load:** repo hooks load only in a cloud session with **one** repository that is not a thread inside a Claude project. Development sessions therefore attach only this repo. If the sentinel is missing at session start, hooks are off: the agent follows the `AGENTS.md` rules, runs the checks by hand, and says so in the PR.

**CI on every PR**
- Everything in `npm run check` (typecheck, lint, unit tests on recorded fixtures) plus the build, on each Node major line `engines` allows (22, 24 and 26). Evals run in the agent's session, not CI (§10).
- **Package check:** `npm run pack:check` packs the package as `npm publish` would and runs it with `npx` from an install of the tarball (spec R1).
- **Workflow security:** triggers use `pull_request`, never `pull_request_target`; default `permissions: contents: read`, widened per job only where needed (the weekly check needs `issues: write`).
- **No silent skips:** lint forbids `.skip` and `.only` in tests, and CI fails if the test runner reports any skipped test.
- MCP Inspector CLI: `tools/list --strict` (schema portability) and a `tools/call` smoke test against fixtures.
- **Behaviour snapshots:** CI regenerates `test/behavior/` (tool names, descriptions and schemas, and the outputs of a fixed set of tool calls on fixtures) and fails on any difference from the committed files. A PR that changes behaviour on purpose updates the snapshots, so the PR diff is the behaviour report maintainers review.
- **Consistency tests**, so docs can't drift from code: every path named in `AGENTS.md`, `CLAUDE.md` and the skills exists; server instructions and tool descriptions name only tools that exist.
- **File size:** ESLint `max-lines` (about 400) on hand-written `src/**`; an exception is an inline disable comment with a reason.

**Guard tests** run in CI on every PR (`.github/workflows/guard-tests.yml`).

**Weekly live check** (scheduled workflow): a script calls the tools directly against the live API, with no model and no Anthropic key, and opens an issue on any drift.

## 6. Untrusted input

The repo is public, so anyone can comment on its issues and PRs, and comments can carry prompt injection. The agent also posts and labels under a maintainer's account, so its own actions would otherwise look trusted.

The rules are under "Trust" in `AGENTS.md`. The reasons:

- **Maintainers only:** anyone else's comment may carry injection, so it is quoted to maintainers, not acted on. Only maintainers' comments are distilled into instructions (§9).
- **Trust list read from `main` on GitHub:** so a PR can't change its own trust list, and a stale local copy can't keep a removed maintainer trusted. `author_association` is a cross-check because the collaborator list isn't readable from cloud sessions.
- **`ready` set only by a maintainer, and issue text from others is data:** because the agent can label under a maintainer's account, and an issue's author can edit it after labelling.
- **Footer marker:** agents post as a maintainer, so their text would otherwise look trusted. The marker is a line among the last few, because a session link may follow it. Quoted footers don't count, so a quote-reply stays the maintainer's. A maintainer who drafts a request with an agent elsewhere removes the footer.

This section covers the development workflow. How the server itself handles untrusted input (tool arguments from calling agents, and upstream API data that flows back into their context) is a product requirement and belongs in the spec's security section.

## 7. Skills and reviewer agent

**`milestone`** — the standard loop for each milestone:
1. Confirm the task came from the session or from a `ready` issue (`AGENTS.md`); plan tasks from criterion IDs.
2. Write tests and evals first.
3. Implement.
4. Run `npm run check`.
5. Run `eval-run`.
6. Run `spec-reviewer`, with the draft description as a file.
7. Open a draft PR with the template's evidence.
8. Subscribe to PR activity; fix CI failures and act on maintainers' comments (§6). Run a new `spec-reviewer` and reread the description when `AGENTS.md` ("Independent review", "Description matches the diff") calls for it, up to its three-round cap (one more for a hand-resolved merge of `main` after it).
9. **Lessons:** fill in the PR's "Lessons" section (`AGENTS.md`).

**`eval-run`** — runs the eval comparison and writes the report for the PR (§8).

**`retro`** — the "compound" step, run at the retro points in `AGENTS.md`. Retros at each merge and each session end catch feedback while it is fresh, including in-session corrections GitHub never sees; the earned-rules bar keeps them from bloating the instructions. The full retro's checklist:
1. **Collect:** the milestone PRs' Lessons and Reviewer findings sections and retro comments, maintainers' comments, CI failures, and outcomes: reverts, fix-forwards, PRs closed without merging.
2. **Classify each:** one-off; automate it (test, lint rule, hook — preferred); or instruction (path-scoped rule first, then `AGENTS.md`, or `CLAUDE.md` if Claude-specific).
3. **Write it up:** a PR with the `docs/learnings/` entry, plus small, itemized instruction edits with provenance links for earned rules only. Never rewrite a whole file.
4. **Prune:** keep `AGENTS.md` and `CLAUDE.md` under 200 lines together; remove duplicates, contradictions and stale rules in them, the rules and the skills. Accretion in the product's prompts (server instructions, tool descriptions) is proposed as an implementation PR (§4).
5. **Spec drift:** compare the implementation with the acceptance criteria; propose spec amendments as a PR, never silently.
6. **Record the signals** (§9).

**`spec-reviewer` subagent** — doesn't edit the checkout it reviews: its tools are Read, Grep, Glob and Bash, and Bash is for `git diff`/`log`/`show`, `gh api` GET, and running the tests, scripts or CI steps a claim rests on, in a copy of its own under the scratchpad. It sees the diff, the rules as they stand at the base ref (`docs/spec.md`, `AGENTS.md`, `CLAUDE.md`, this document, `.claude/rules/`; the branch's copies are part of the change, so a PR can't rewrite the rules that judge it, except that a spec PR's new spec is its subject) and the PR description (or a description file when the PR body isn't current), but not how the code was written, and reports the commit it reviewed, correctness against the spec, any unlisted change to a check (`.claude/`, workflows, `AGENTS.md`, `CLAUDE.md`, the scripts, tools and config behind `npm run check`, `smoke` and CI, including `devDependencies`, `engines` and lockfile entries marked `"dev": true`, an expected eval answer, a deleted or loosened test), a bug fix without its "Bug introduced by" line, and claims in the PR description that the diff doesn't support. Gaps: hooks load from the working tree, but the subagent's own definition and the `AGENTS.md` and `CLAUDE.md` it gets as its own instructions are copies the session loaded earlier, which can lag the working tree even after a commit (#73 round 3 got a definition from an earlier commit; in the PR that closes #72, round 1 got the base's `CLAUDE.md` and definition, round 2 the previous commit's definition). So a PR that edits them can put its own rules, or stale ones, in front of its reviewer (maintainer decision, https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ; item from https://github.com/genome-nexus/genome-nexus-mcp/issues/72#issuecomment-7687962279). The path-scoped `.claude/rules/` files it is given when it reads a matching file aren't read from the base either, so the same can apply to a PR that edits a rule (#116 round 3; #117, assigned by a maintainer in https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ). The reviewer judges by the base copies it reads with `git show`, and CI runs the branch's own tests and scripts, so a PR can still change a check and its test together; listing every check change puts them in front of a maintainer (https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ, #72). It is told to skip style.

Evals for `retro` itself are in `evals/retro/` (#1): three cases, run by hand with `claude plugin eval`, not in CI. They are kept as a reference and not maintained (#163).

## 8. Evals for the MCP server

- **Tasks:** 15–20 independent, read-only, realistic questions, including multi-step ones, modeled on Anthropic's `mcp-builder` evaluation format. Each has one answer checkable by string match, e.g. "What protein change does 7:g.140453136A>T cause on the MSK transcript?" → `p.V600E`.
- **Stability:** questions whose answers depend on live data that can change belong to the weekly live tier, not the per-PR tier. For example, the GRCh38 instance takes VEP results live from Ensembl, which can change without notice.
- **Harness:** headless Claude Code (`claude -p`) with only the server configured as an MCP server, run from an empty working directory with project settings off, so the eval agent doesn't load this repo's `AGENTS.md`, `CLAUDE.md`, skills or hooks (§12). A custom loop on the Messages API is the fallback; the API's MCP connector only reaches remote servers.
- **Metrics:** accuracy, tool calls per task, and tool errors (frequent invalid-parameter errors point to an unclear tool description).
- **Comparison:** each report runs the PR head's question set against the server built from `main` and from the PR head, with the same model in the same session. It records the model and hashes of the question set and of the tool descriptions and server instructions. New questions and questions with changed expected answers are reported separately.
- **Small model:** when a PR changes tool descriptions or server instructions, one run uses a small model, because unclear descriptions hurt weak models most.
- **v1 tiers:** every PR gets fixture-based tests in CI and the eval comparison from the agent's session. Multiple trials, a holdout set and "graduating" saturated tasks are deferred. A holdout can't be hidden in a public repo the agent reads.
- **Credentials:** none in the repo for now; evals run in the agent's session (§10). Running them in CI later needs an Anthropic API key or Claude OAuth token as a repo secret, and a spend ceiling.

## 9. Learning loop

- **Earned rules only:** a rule is added when a mistake repeats, a review catches something the agent should have known (a subagent reviewer's finding only on a second PR), or a maintainer repeats a correction.
- **Order of preference:** automation (test, lint, hook), then a path-scoped rule, then `AGENTS.md` (or `CLAUDE.md` if Claude-specific).
- **Provenance:** every rule links to the PR or comment it came from, so it can be audited and pruned.
- **Signals**, recorded as a table in each milestone retro's learnings entry:
  - review comments per PR
  - CI fix rounds per PR
  - repeated mistakes (a learning hit twice)
  - eval pass rate
  - **outcomes**, since review comments are opinions and outcomes aren't: reverts and fix-forward PRs, PRs closed without merging, and reviewer recall (escaped bugs that review flagged on the PR that introduced them). Bug-fix PRs name that PR ("How work flows" in `AGENTS.md`) (https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ, #72, from jjgao/agent-workflow-template#8).
  - `AGENTS.md` + `CLAUDE.md` line count

## 10. Decisions

**Made**
- **Trusted reviewers:** all maintainers (§6).
- **Ruleset on `main`:** later; set before the scaffolding PR merges (§5).
- **Merging and publishing:** the agent does either only when a maintainer asks for that PR or release in the session (§3).
- **Instructions:** shared rules in `AGENTS.md`, imported by `CLAUDE.md`; the agent asks only at gates (see "How work flows" in `AGENTS.md`).
- **Spec location:** Markdown in the repo (`docs/spec.md`), discussed as PR line comments.
- **Eval credentials:** no repo secret for now; evals run in the agent's session and the report is attached to each PR. Revisit if in-session runs prove unreliable or before the first release (G4); a secret would also enable the `@claude` GitHub Action.

No open process decisions remain.

Product questions, such as the npm package name and whether and where to run a hosted instance, are open questions for the spec (G1), not for this process.

## 11. Bootstrapping order

1. Done: the uncommitted spike code was discarded; findings remain in #1.
2. **G0:** this document (#2, merged); `AGENTS.md` and `CLAUDE.md` with what is knowable before code (#3); then the scaffolding PR with the code-independent parts (#4): `retro`, `spec-reviewer`, the guard and sentinel hooks, PR template, the trusted-reviewers file. Maintainers set the ruleset before it merges. CI, tooling (Node version, test runner, linter), the Stop hook and the `milestone` and `eval-run` skills come with the first code.
3. **G1:** `docs/spec.md` rewritten as acceptance criteria. The agent interviews maintainers one question at a time, then discussion continues in the PR.
4. **G2:** evals and plan.
5. Implementation milestones (G3), each followed by `retro`, and releases (G4) in the order the plan sets.

## 12. To confirm when building

- Confirmed: the Stop hook's loop-guard field is `stop_hook_active`, and Claude Code ends the turn after eight consecutive continuations (adjustable with `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`).
- Whether REST `performed_via_github_app` marks the agent's comments, labels and issues. If it does, it becomes the primary marker of the agent's own text, with the footer as backup.
- The `claude -p` flags that isolate eval runs from project settings (e.g. `--strict-mcp-config`, settings sources), that a nested `claude -p` can authenticate inside a cloud session, and that the session's network allows the Genome Nexus API hosts.
- Whether `/doctor prompt-audit` exists, for `retro`'s prune step.
- That a PreToolUse hook returning an `ask` decision still prompts in every permission mode, for merge and publish calls. The hooks docs confirm it for auto mode only.

## Sources

- Claude Code docs: memory/CLAUDE.md, skills, subagents, hooks, GitHub Actions, plugin evals, headless, cloud environments, best practices — code.claude.com/docs/en/{memory, skills, sub-agents, hooks, github-actions, plugin-evals, headless, cloud-environments, best-practices}
- Anthropic engineering: "Writing effective tools for agents"; "Demystifying evals for AI agents"; `mcp-builder` skill evaluation guide (github.com/anthropics/skills)
- MCP Inspector CLI (github.com/modelcontextprotocol/inspector); Claude API MCP connector (platform.claude.com)
- GitHub Spec Kit (github.blog); Kiro specs (kiro.dev); Böckeler, "Exploring SDD tools" (martinfowler.com)
- Every, "Compound engineering"; ACE (arXiv 2510.04618) on incremental context updates
- Willison, "The lethal trifecta" and the GitHub MCP exploit write-up
- Lessons from cBioPortal/cbioportal-mcp (commit 84713b7 and history): behaviour-diff CI (there gated by an `mcp-behavior-change` label; here replaced by committed snapshots); doc-consistency tests; features rolled back for lack of benchmarks (f336211, b3b1339, d4178d5, 85d324d); prompt accretion; a stale agent guide; commits under a placeholder identity
