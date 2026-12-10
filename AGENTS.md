Agents must communicate with the user in Chinese.

## Agent skills

Each skill lives in `.agents/skills/<name>/` (Codex reads that directory); `.claude/skills/<name>` is a symlink to it (Claude Code reads that one). Edit files under `.agents/skills/`; `pnpm lint:docs` checks the layout, the links, and that this list matches.

- `verify-sfly`: drive a real control plane, Agent and Web console to prove a change works, when tests alone are not enough evidence. Use it after changing the frontend, control plane, Agent or SDK. Start with `pnpm verify:app:up` (Linux only; on macOS run it inside `pnpm linux`, see the skill).
- `verify-task-dispatch`: model-check the task dispatch protocol with TLC. Use it after changing dispatch, result, heartbeat, lease or retry logic in `apps/server/src/engine/`, the Hello/Welcome handling, `serve` loop or task ledger in `agent/src/`, or the matching messages in `proto/sfly/agent/v1/agent.proto`. Run `pnpm verify:dispatch`.

### Issue tracker

Issues are tracked in GitHub Issues for `x7yue/sfly`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five triage labels, the roadmap labels `roadmap`, `merged-to-dev` and `needs-decision`, and `later` for deferred work (it replaces the status label). See `docs/agents/triage-labels.md`.

### Domain docs

Single context: `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

### Branches, PRs and releases

Read it before creating a branch, opening or merging a PR, or closing an issue: roadmap issues go through `dev`, everything else through `main`; each branch's section says when a PR may be merged and by whom. See `docs/agents/branching-and-release.md`.
