---
paths:
  - ".claude/skills/**"
  - "evals/**"
---

# Changing a skill or the eval harness

Skills drive the harness and each other (the milestone skill runs `eval-run`, which runs the harness). Before changing a skill's steps or the harness's behaviour (its commands, exit codes or outputs), `git grep` the skill's name or the harness command for every use of it (e.g. other skills, `.claude/agents/`, `evals/README.md`, `docs/process.md`, `docs/plan.md`, the PR template and the Commands section of `AGENTS.md`), reread each one, and update it in the same PR. (Repeated: the harness's new exit code broke `eval-run`'s advice, #36 Lessons; a change to `eval-run` left the milestone skill with no push step, #37 Lessons; retro #45.)
