---
paths:
  - ".claude/skills/**"
  - ".claude/agents/**"
  - "evals/**"
  - "scripts/**"
  - "package.json"
  - "AGENTS.md"
  - "CLAUDE.md"
---

# Changing a skill or the eval harness

Skills drive the harness, the npm scripts and each other (the milestone skill runs `eval-run`, which runs the harness). Before changing a skill's steps, an agent definition, a rule in `AGENTS.md` or `CLAUDE.md` that a skill or `docs/process.md` restates, or the behaviour of the harness or a script (its commands, exit codes or outputs), `git grep` its name or command for every use of it (e.g. other skills, `.claude/agents/`, `evals/README.md`, `docs/process.md`, `docs/plan.md`, the PR template and the Commands section of `AGENTS.md`), reread each one, and update it in the same PR; a use under `.claude/` goes in an instruction PR merged together with the change (`AGENTS.md`, Instruction changes). (Repeated: the harness's new exit code broke `eval-run`'s advice, #36 Lessons; a change to `eval-run` left the milestone skill with no push step, #37 Lessons; retro https://github.com/genome-nexus/genome-nexus-mcp/issues/45; a rule changed in `AGENTS.md` left the milestone skill restating the old one, #40 round 1 (deferred), and again with `docs/process.md`, #52 round 1; #47.)
