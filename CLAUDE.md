@AGENTS.md

## Claude Code

- **Asking:** use the AskUserQuestion tool, one question per call.
- **Memory lives in the repo.** Cloud sessions don't share personal or auto memory, so anything worth keeping goes into this repo through a PR (see "Instruction changes" above).
- **Cloud sessions:** attach only this repository. Repo hooks load only in a session with one repository that is not a thread inside a Claude project. Until hooks exist, follow the rules above by hand.
- **GitHub from cloud sessions:** only `gh api` (REST) works; `gh pr`, `gh issue` and GraphQL are refused. Draft and ready state live under `repos/{owner}/{repo}/pulls/{n}/ccr/` (`ready_for_review`, `convert_to_draft`).
- **Your own posts** end with the Claude Code footer (see Trust above), so other sessions can recognise them.
