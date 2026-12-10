---
name: milestone
description: The standard loop for building one task of a milestone (docs/process.md §7), from M3 on - confirm the task, tests and evals first, implement, check, eval-run, independent review, draft PR, CI and comments, Lessons. Use when starting a plan task (docs/plan.md) or a ready issue.
argument-hint: "<task, e.g. T3.1, or issue number>"
---

# milestone

The loop from `docs/process.md` §7. The rules it follows are in `AGENTS.md`; this skill puts them in order and doesn't repeat them.

1. **Confirm the task.** It came from a maintainer in the session or from a `ready` issue (`AGENTS.md` "How work flows" and "Trust"). Find its row in `docs/plan.md` and the criterion IDs it covers in `docs/spec.md`. If there is no issue, open one first. Branch from the task's base, stacking on an open PR when the task needs its code.
2. **Tests and evals first.**
   - Write a unit test for each criterion ID, on recorded fixtures (`test/fixtures/README.md`; record new upstream calls with `npm run fixtures:record`).
   - Check that the eval questions in `evals/questions.json` for this milestone still hold. A question needs a `verified` note from a live call, and a change to an expected answer goes in the PR's "Changed expected answers".
3. **Implement,** in small PRs (`AGENTS.md`, about 400 lines). A tool description or server instruction change is a behaviour change: it needs the eval comparison, including Haiku.
4. **Check:** run `npm run check`, `npm run build` and `npm run smoke`. When behaviour changed on purpose, run `npm run snapshots:update` and read the diff in `test/behavior/`.
5. **Evals:** run the `eval-run` skill and put its report in the PR.
6. **Review:** run a new `spec-reviewer` round on the diff, giving it the draft description as a file (`AGENTS.md` "Independent review"). Fix what it finds, and record the round under "Reviewer findings" with the head SHA.
7. **Draft PR:** fill in every section of `.github/pull_request_template.md`.
8. **Follow the PR:** subscribe to its activity. Fix CI failures, and act only on maintainers' comments (`AGENTS.md` "Trust"). After each push, run a new review round when `AGENTS.md` calls for one, up to three rounds, and reread the description against the diff.
9. **Lessons and ready:** fill in "Lessons" with any mistake of your own that GitHub doesn't show. Mark the PR ready when the checks pass and every section is filled. Never merge.

At the end of the milestone, run the `retro` skill in `milestone` mode.
