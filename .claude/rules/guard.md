---
paths:
  - ".claude/hooks/guard*.mjs"
---

# Changing the guard

Before the first review round of a change to `.claude/hooks/guard.mjs`, try to get around the change yourself: abbreviated options, config keys and other subcommands with the same effect. Close each gap you find and add a regression test, or list it as a known gap in the guard's header comment and in `docs/process.md` §5. Probing earlier doesn't end review findings (#4 had an adversarial round after its first review and still got more), but it moves the obvious ones before the review. (Repeated: guard bypasses came up in every review round of #4 and #9; https://github.com/genome-nexus/genome-nexus-mcp/pull/9#issuecomment-7573301123.)

Probe it for no verdict too: whatever new guard code reads or calls (files a command names, git, `gh api`), try inputs that crash it, hang it or take longer than the hook's 60-second timeout, such as a device or FIFO for a file, or a slow network for each call, summed over every segment of one command. A guard that gives no verdict lets the whole command run, including segments it would deny. Bound each read and call, and deny when a bound is reached. (Repeated: #77 rounds 2 and 3, #100 round 1, #101; maintainer decision, https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ, #102.)
