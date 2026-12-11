---
paths:
  - "docs/spec.md"
  - "docs/plan.md"
---

# Amending the spec

Before you push a change to an acceptance criterion, `grep` `docs/spec.md` and `docs/plan.md` for every criterion and plan row that mentions the same requests, budgets, rows, statuses, endpoints or enrichments, reread each one, and fix any it now contradicts in the same change. Then check the amended text against what `src/` already does, citing the code, and say in the PR where the spec and the code differ. (Repeated: I7 against E6, #17 round 2; each A8 fix contradicted E5b, B5 or A13, #38 Lessons; A12 against E7, #26 round 4; A4 against A5 and A18, and A9 against the code's `p.X126_splice` link, #51 round 1; M2 retro, https://github.com/genome-nexus/genome-nexus-mcp/issues/47.)
