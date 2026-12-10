---
name: eval-run
description: Run the eval comparison for a PR and write its "Eval report" section (docs/process.md §8) - the PR head's questions against the server built from main and from the PR head, with the same model. Use on your own PRs, or a maintainer's, from T2.4 on, before marking them ready, and again when a later push changes src/, evals/ or the server's prompts.
argument-hint: "[opus | opus,haiku] [--ids q01,q10]"
---

# eval-run

Puts `docs/process.md` §8 into practice with `evals/harness.ts` (`evals/README.md`). Each run spends the maintainer's model usage: run once per PR head that needs a report, not after every edit.

Only for your own PR or one a maintainer wrote. Building a PR runs its code, which `AGENTS.md` "Never" forbids for anyone else's.

## 1. Choose

- **Questions:** the `pr` tier answerable at the current milestone. The plan's "Evals answerable after" lists (`docs/plan.md`) add up: at M3, take M2's list and M3's. Pass them with `--tier pr --ids <list>`.
- **Models:** Opus on every PR. Add Haiku when the PR changes tool descriptions, server instructions or the workflow skill (`evals/README.md`).

## 2. Build both servers

Work under the scratchpad, never inside the checkout you're developing in. Use absolute paths and join commands with `&&`.

- **Head:** `npm run build` in the PR's checkout.
- **Main:** `git fetch origin main`, and note main's SHA (`git rev-parse origin/main`). If `git ls-tree origin/main package.json src/index.ts` lists neither, main has no server yet: go to step 3 with the head alone. Otherwise run `git worktree add <scratchpad>/eval-main origin/main`, and in it `npm ci` (or symlink the PR checkout's `node_modules` when the lockfiles match), then `npm run build`.

## 3. Run

From the PR head's checkout, so both builds answer the head's questions with the head's harness. Behind an HTTPS proxy, prefix each command with `NODE_USE_ENV_PROXY=1`:

```bash
node evals/harness.ts run --server <scratchpad>/eval-main/dist/index.js --model opus --label main --tier pr --ids q01,q10,q21 --out <scratchpad>/main-opus.json
node evals/harness.ts run --server <checkout>/dist/index.js --model opus --label head --tier pr --ids q01,q10,q21 --out <scratchpad>/head-opus.json
git show origin/main:evals/questions.json > <scratchpad>/main-questions.json
node evals/harness.ts compare <scratchpad>/main-opus.json <scratchpad>/head-opus.json --base-questions <scratchpad>/main-questions.json
```

Repeat for each model. If main has no `evals/questions.json`, leave out `--base-questions` and say in the report that every question is new.

## 4. Read the result

- **Setup errors** (`claude -p` didn't start, the server didn't connect, the agent had other tools) make a run invalid. Fix the setup and run it again; never report them as failed questions.
- **Timeouts** on main and the head alike are probably setup or upstream: rerun once. A timeout on the head alone is a likely regression, such as a hang: treat it as one.
- **A question that passes on main and fails on the head** is a regression. Fix it, or explain it in the PR. Never change, or delete, a question or an expected answer to make a run pass (`evals/README.md`).
- **"Answered without calling the server"** fails the question: the server's description or instructions didn't lead the agent to it.
- **Changed expected answers** in the report must each be listed in the PR's "Changed expected answers" section (`AGENTS.md`). A removed question needs a reason in the PR.
- **Tool errors** include errors a question provokes on purpose (q10's `REF_MISMATCH`). Look for new ones.

## 5. Report

Paste each model's `compare` output into the PR's "Eval report" section, or into the draft description file if the PR isn't open yet. Give the head SHA and main's SHA it ran on, which questions and models were run, and why Haiku was or wasn't included.

Then clean up: delete a symlinked `node_modules` in the main worktree first (`.gitignore`'s `node_modules/` doesn't match a symlink, so `git worktree remove` would refuse), then `git worktree remove <scratchpad>/eval-main`. Never add `--force`.
