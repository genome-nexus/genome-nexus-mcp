---
paths:
  - ".claude/hooks/guard*.mjs"
---

# Changing the guard

Before the first review round of a change to `.claude/hooks/guard.mjs`, try to get around the change yourself: abbreviated options, config keys and other subcommands with the same effect. Close each gap you find and add a regression test, or list it as a known gap in the guard's header comment and in `docs/process.md` §5. Probing earlier doesn't end review findings (#4 had an adversarial round after its first review and still got more), but it moves the obvious ones before the review. (Repeated: guard bypasses came up in every review round of #4 and #9; https://github.com/genome-nexus/genome-nexus-mcp/pull/9#issuecomment-7573301123.)
