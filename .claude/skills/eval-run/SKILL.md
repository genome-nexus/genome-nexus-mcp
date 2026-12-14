---
name: eval-run
description: Run the eval comparison for a PR and write its "Eval report" section (docs/process.md §8) - the PR head's questions against the server built from main and from the PR head, with the same model. Use on your own PRs, or a maintainer's, from T2.4 on, before marking them ready, and again when a later push changes src/, evals/ or the server's prompts.
---

# eval-run

Puts `docs/process.md` §8 into practice with `evals/harness.ts` (`evals/README.md`), which needs Node 22.18 or later. Each run spends the maintainer's model usage: run once per PR head that needs a report, not after every edit.

Only for your own PR or one a maintainer wrote. Building a PR runs its code, which `AGENTS.md` "Never" forbids for anyone else's.

## 1. Choose

- **Questions:** the `pr`-tier questions for the tasks delivered so far, including this PR's. The plan's "Evals answerable after" lists (`docs/plan.md`) add up: mid-M3, take M2's list and those of M3's questions whose tasks are on main or in this PR. Pass them with `--tier pr --ids <list>`.
- **Models:** Opus on every PR. Add Haiku when the PR changes tool descriptions, server instructions or the workflow skill (`evals/README.md`).

## 2. Build both servers

Work under the scratchpad, never inside the checkout you're developing in. Use absolute paths and join commands with `&&`.

- **Head:** in the PR's checkout, check that `git status --porcelain` prints nothing and that `git rev-parse HEAD` is the PR's pushed head, so the report's SHA is what was built. Then `npm run build`.
- **Main:** `git fetch origin main`, and note main's SHA (`git rev-parse origin/main`). If `git cat-file -e origin/main:src/index.ts` fails, main has no server yet: run the head alone (step 3) and report it as in step 5. Otherwise run `git worktree add <scratchpad>/eval-main origin/main`, and in it `npm ci` (or symlink the PR checkout's `node_modules` when the lockfiles match), then `npm run build`.

## 3. Run

From the PR head's checkout, so both builds answer the head's questions with the head's harness. Behind an HTTPS proxy, prefix each command with `NODE_USE_ENV_PROXY=1`:

```bash
node evals/harness.ts run --server <scratchpad>/eval-main/dist/index.js --model opus --label main --tier pr --ids <ids> --out <scratchpad>/main-opus.json
node evals/harness.ts run --server <checkout>/dist/index.js --model opus --label head --tier pr --ids <ids> --out <scratchpad>/head-opus.json
git cat-file -e origin/main:evals/questions.json && git show origin/main:evals/questions.json > <scratchpad>/main-questions.json
node evals/harness.ts compare <scratchpad>/main-opus.json <scratchpad>/head-opus.json --base-questions <scratchpad>/main-questions.json
```

Repeat for each model. If main has no `evals/questions.json`, leave out `--base-questions` and say in the report that every question is new. Run each command in its own call, as `cd <checkout> && <command>` (step 2), with every placeholder path written out in full rather than in a shell variable; in the background, if you want. Don't fold them into one hand-written script: two such wrappers failed in one session, with a bad `tail` and with variables set only in a backgrounded part (#137 and #138 Lessons, #139).

## 4. Read the result

`run` exits non-zero when any run was invalid; each such question carries its error.

- **Errors on both builds** (`claude -p` didn't start, `claude` exited with an error or couldn't run, the agent's tools weren't listed or weren't only the server's) are setup problems. Fix the setup and run again; never report them as failed questions.
- **Errors or timeouts on the head alone,** such as "the server did not connect" or a hang, are likely regressions: treat them as one. A timeout on both builds is probably upstream: rerun once.
- **A question that passes on main and fails on the head** is a regression. Fix it, or explain it in the PR. Never change, or delete, a question or an expected answer to make a run pass (`evals/README.md`). The failing cell shows the answer the agent gave.
- **"Answered without calling the server"** fails the question: the server's description or instructions didn't lead the agent to it.
- **Changed expected answers** in the report must each be listed in the PR's "Changed expected answers" section (`AGENTS.md`). A removed question needs a reason in the PR.
- **Tool errors** include errors a question provokes on purpose (q10's `REF_MISMATCH`). Look for new ones.

## 5. Report

Paste each model's `compare` output into the PR's "Eval report" section, or into the draft description file if the PR isn't open yet. Give the head SHA and main's SHA it ran on, which questions and models were run, and why Haiku was or wasn't included.

When main has no server, there is nothing to compare: never compare the head's report with itself. Give a table of the head's results from its JSON report (each question's expected answer, `got`, `passed`, `toolCalls`, `toolErrors` and `error`), its two hashes, and "main (<sha>) has no server yet".

Then clean up. If you symlinked `node_modules`, remove the link alone with `rm <scratchpad>/eval-main/node_modules`: no `-r` and no trailing slash, which would empty the PR checkout's `node_modules` through the link. (`.gitignore`'s `node_modules/` doesn't match a symlink, so `git worktree remove` would refuse it.) Then `git worktree remove <scratchpad>/eval-main`. Never add `--force`.
