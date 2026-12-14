---
paths:
  - ".claude/hooks/guard*.mjs"
---

# Changing the guard

Before the first review round of a change to `.claude/hooks/guard.mjs`, try to get around the change yourself: abbreviated options, config keys and other subcommands with the same effect. Close each gap you find and add a regression test, or list it as a known gap in the guard's header comment and in `docs/process.md` §5. Probing earlier doesn't end review findings (#4 had an adversarial round after its first review and still got more), but it moves the obvious ones before the review. (Repeated: guard bypasses came up in every review round of #4 and #9; https://github.com/genome-nexus/genome-nexus-mcp/pull/9#issuecomment-7573301123.)

Probe it for no verdict too: whatever new guard code reads or calls (files a command names, git, `gh api`), try inputs that crash it, hang it or outlast the hook's timeout, such as a device or FIFO for a file, or a slow network for each call, summed over every segment of one command. A guard that gives no verdict lets the whole command run, including segments it would deny. Bound each read and call, and deny when a bound is reached. (Repeated: #77 rounds 2 and 3, #100 round 1 (open as #101); maintainer decision, https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ, #102.)

When guard code adds a cache or a result for "couldn't tell" (a lookup that timed out or was skipped for the bound above), check every reader of that value, not only the one you are changing: each must deny on it, as above, never fall back to a value that passes (empty, "none", "found"). A lookup that fails with a real meaning (not a git repository, no such remote) is an answer, not unknown. Keep unknown apart from a real answer in the denial too: say what couldn't be read, and don't blame the input, which is a different fix for the agent. (Repeated: #100 and #110 Lessons, a cached or unread value that would have passed; #108 rounds 1 and 2 and #110 round 1, a reason that mixed up "couldn't check" and "wrong SHA"; maintainer decision, https://claude.ai/code/session_01NZwWQwBRzfF8pdbaagCdzZ, #112.)
