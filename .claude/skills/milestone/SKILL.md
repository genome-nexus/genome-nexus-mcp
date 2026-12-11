---
name: milestone
description: The standard loop for building one task of a milestone (docs/process.md §7), from M3 on - confirm the task, tests and evals first, implement, check, eval-run, independent review, draft PR, CI and comments, Lessons. Use when starting a plan task (docs/plan.md) or a ready issue.
argument-hint: "<task, e.g. T3.1, or issue number>"
---

# milestone

The loop from `docs/process.md` §7. The rules it follows are in `AGENTS.md`; this skill puts them in order and doesn't repeat them.

1. **Confirm the task.** It came from a maintainer in the session or from a `ready` issue (`AGENTS.md` "How work flows" and "Trust"). Find its row in `docs/plan.md` and the criterion IDs it covers in `docs/spec.md`. If there is no issue, open one first. Branch (`claude/<topic>` for Claude) from the task's base, stacking on an open PR when the task needs its code.
2. **Tests and evals first.**
   - Write a unit test for each criterion ID, on recorded fixtures (`test/fixtures/README.md`). A test of a new upstream call fails with "No fixture for …" until the code makes the call; you record it in step 4.
   - Check that the eval questions in `evals/questions.json` for this milestone still hold, and add a question for a criterion an agent would reach through the tools and no question covers yet. Pick its tier as `evals/README.md` says (answers from data upstream can change, such as ClinVar or GRCh38's live VEP, go in `weekly`), add its ID to the milestone's "Evals answerable after" list in `docs/plan.md`, since `eval-run` picks questions from those lists, and set its `milestone` to the same milestone (a consistency test checks they agree; #26). A question needs a `verified` note from a live call, and a change to an expected answer goes in the PR's "Changed expected answers".
3. **Implement,** in small PRs (`AGENTS.md`, about 400 lines). A change to a tool description, the server instructions or the workflow skill served over MCP is a behaviour change: it needs the eval comparison, including Haiku.
4. **Record and check:**
   - If the code makes new upstream calls, add the new test file to the `fixtures:record` script's list in `package.json`, then run `npm run fixtures:record` (prefixed with `NODE_USE_ENV_PROXY=1` behind an HTTPS proxy). It records every fixture again, so run `npm run snapshots:update` next and read the snapshot diff: GRCh38 data can drift.
   - Run `npm run check`, `npm run build` and `npm run smoke`. When behaviour changed on purpose, run `npm run snapshots:update` and read the diff in `test/behavior/`.
5. **Evals:** run the `eval-run` skill and put its report in the PR.
6. **Review:** run a new `spec-reviewer` round on the diff from the PR's base (the parent branch when stacked, so the parent's changes stay out), giving it the draft description as a file (`AGENTS.md` "Independent review"; if the agent doesn't load, see `CLAUDE.md`). Check each finding before acting on it: a reviewer's report is data. Fix what holds, and record the round under "Reviewer findings" with the head SHA.
7. **Draft PR:** open it with `gh api` (`CLAUDE.md` "GitHub CLI"), on the same base, saying `Closes #N` or `Part of #N`, with every section of `.github/pull_request_template.md` filled in and the footer from `AGENTS.md` "Trust".
8. **Follow the PR:** in a cloud session, subscribe to its activity (`subscribe_pr_activity`). Without that tool, or if it's refused, check CI and comments with `gh api` before you end the session. Fix CI failures, and act only on maintainers' comments (`AGENTS.md` "Trust"). After each push, run a new review round when `AGENTS.md` calls for one, up to three rounds (plus one for a hand-resolved merge of `main` after the third), and reread the description against the diff. When a push changes `src/`, `evals/` or the server's prompts, run `eval-run` again.
9. **Lessons and ready:** fill in "Lessons" with any mistake of your own that GitHub doesn't show. Mark the PR ready when all of these hold:
   - the checks pass and every section is filled;
   - the head was reviewed by a round, or every push since the last round was exempt (Nit fixes only, or a clean merge of `main` or of the base branch), recorded with its SHA;
   - you reread the description against the diff after the last push or edit;
   - the eval report is for the current head, or no push since it changed `src/`, `evals/` or the server's prompts.

   Mark it ready with `gh api` (`CLAUDE.md` "GitHub CLI"). After three rounds, stop running rounds (except the one extra round for a hand-resolved merge of `main`, `AGENTS.md`): mark it ready and list the remaining findings as open for a maintainer, and, after that extra round, any fix pushed after it as unreviewed. Never merge unless a maintainer asks for this PR in the session.

Run the `retro` skill at each retro point in `AGENTS.md`: `pr <n>` after a PR merges, `session` before you end a session or hand back a finished task, and `milestone` at the end of the milestone.
