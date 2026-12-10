---
name: eval-run
description: Run the eval comparison for a PR and write its "Eval report" section (docs/process.md §8) - the PR head's questions against the server built from main and from the PR head, with the same model. Use on every PR from T2.4 on, before marking it ready, and again when a later push changes src/, evals/ or the server's prompts.
argument-hint: "[opus | opus,haiku] [--ids q01,q10 | --milestone M2]"
---

# eval-run

Puts `docs/process.md` §8 into practice with `evals/harness.ts` (`evals/README.md`). Each run spends the maintainer's model usage: run once per PR head that needs a report, not after every edit.

## 1. Choose

- **Questions:** the `pr` tier answerable at the current milestone (`docs/plan.md`, "Evals answerable after"). Use `--tier pr --milestone <M>` where `evals/questions.json` has the `milestone` field, else `--ids` with the plan's list.
- **Models:** Opus on every PR. Add Haiku when the PR changes tool descriptions, server instructions or the workflow skill (`evals/README.md`).

## 2. Build both servers

Work under the scratchpad, never inside the checkout you're developing in. Use absolute paths and join commands with `&&`.

- **Head:** `npm run build` in the PR's checkout.
- **Main:** `git fetch origin main`, then `git worktree add <scratchpad>/eval-main origin/main`. In it, run `npm ci` (or symlink the PR checkout's `node_modules` when the lockfiles match), then `npm run build`. If main has no `dist/index.js` after the build (no server yet), report the head alone and say why.

## 3. Run

From the PR head's checkout, so both builds answer the head's questions with the head's harness. Behind an HTTPS proxy, prefix each command with `NODE_USE_ENV_PROXY=1`:

```bash
node evals/harness.ts run --server <scratchpad>/eval-main/dist/index.js --model opus --label main --tier pr --milestone M2 --out <scratchpad>/main-opus.json
node evals/harness.ts run --server <checkout>/dist/index.js --model opus --label head --tier pr --milestone M2 --out <scratchpad>/head-opus.json
node evals/harness.ts compare <scratchpad>/main-opus.json <scratchpad>/head-opus.json
```

Repeat for each model.

## 4. Read the result

- **Run errors** (the server didn't connect, the agent had other tools, `claude` failed) make a run invalid. Fix the setup and run it again; never report them as failed questions.
- **A question that passes on main and fails on the head** is a regression. Fix it, or explain it in the PR. Never change a question or an expected answer to make a run pass (`evals/README.md`).
- **Changed expected answers** in the report must also be listed in the PR's "Changed expected answers" section (`AGENTS.md`).
- **Tool errors** include errors a question provokes on purpose (q10's `REF_MISMATCH`). Look for new ones.

## 5. Report

Paste each model's `compare` output into the PR's "Eval report" section, with the head SHA it ran on. Say which questions and models were run, and why Haiku was or wasn't included. Then remove the main worktree with `git worktree remove <scratchpad>/eval-main`.
