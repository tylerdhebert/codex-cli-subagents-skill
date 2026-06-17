---
name: cli-subagents
description: Use when Codex should delegate work to cursor-agent or opencode as external subagents, especially to compare providers, run one-off reviews, continue prior CLI conversations, discover current model IDs, pass multiline PowerShell prompts, or grant autonomous CLI permissions.
metadata:
  short-description: Run Cursor Agent and OpenCode as subagents
---

# CLI Subagents

Use this skill to own external coding agents through the bundled PowerShell scripts. Do not invoke `cursor-agent` or `opencode` directly for subagent work; always use `cursor-subagent.ps1`, `opencode-subagent.ps1`, and `start-viewer.ps1`.

Always start the session viewer when using this skill so the user can watch the subagent runs you start. Give them the returned `url` in your update or final answer.

Check `cursor-agent --help` and `opencode run --help` before relying on exact flags; the CLIs drift.

## Detached Runs

The detached-run scripts create a repo-local run folder under `.codex-subagents`, write `prompt.md`, `stdout.log`, `stderr.log`, `meta.json`, and a per-run `runner.ps1`, then return JSON with the PID and paths.

Script paths use `$skillRoot`, the folder containing this skill's `SKILL.md`.

```powershell
$root = (Get-Location).Path
$skillRoot = (Resolve-Path '.').Path   # cwd is the skill folder; or set $skillRoot to the install path

$prompt = @'
Implement the agreed plan. Return files changed, commands run, and residual risk.
'@

& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action start -Workspace $root -Prompt $prompt
& (Join-Path $skillRoot 'scripts\cursor-subagent.ps1') -Action start -Workspace $root -Prompt $prompt
& (Join-Path $skillRoot 'scripts\start-viewer.ps1') -Workspace $root
```

Manage a run with the same script:

```powershell
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action status -Workspace $root -RunId <runId>
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action tail -Workspace $root -RunId <runId> -TailLines 120
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action wait -Workspace $root -RunId <runId> -TimeoutSeconds 300
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action stop -Workspace $root -RunId <runId>
```

Omit `-RunId` for `status`, `tail`, `wait`, or `stop` only when the latest run in that workspace is definitely the intended run. A quiet long-running process is not dead by itself; check `status`, then `tail`, then wait or stop deliberately.

Treat `tail` as a log inspection command, not proof of streaming output. The useful final answer usually lands in `stdout.log` at completion. An empty `stdout.log` while `status.running` is `true` is normal. Use `status` for liveness, `wait` for completion, and read `stdout.log` as the final subagent answer.

`start` returns JSON with `runId`, `running`, `pid`, `workspace`, `model`, `runDir`, log paths, and resume IDs when present (`chatId` for Cursor, `session` for OpenCode). Use that output for follow-ups.

When asking multiple agents to write files, give each one a separate worktree or non-overlapping scope. For independent review, keep the prompt minimal so the second agent is not biased by the first agent's conclusion.

### Script Parameters

Both `cursor-subagent.ps1` and `opencode-subagent.ps1` accept:

| Parameter | Used for | Notes |
| --- | --- | --- |
| `-Action` | all | `start`, `status`, `tail`, `wait`, or `stop` |
| `-Workspace` | all | Repo root; defaults to the current directory |
| `-RunRoot` | all | Override run folder; default is `<workspace>\.codex-subagents\cursor` or `\opencode` |
| `-RunId` | all | Required for `status`, `tail`, `wait`, and `stop` unless the latest run in that workspace is definitely the intended run |
| `-Prompt` | `start` | Inline prompt text; provide this or `-PromptFile` |
| `-PromptFile` | `start` | Copy an existing prompt file into the run folder |
| `-Model` | `start` | Cursor default: `composer-2.5`. OpenCode default: `opencode-go/deepseek-v4-pro` |
| `-TailLines` | `tail` | Default `80` |
| `-PollSeconds` | `wait` | Default `10` |
| `-TimeoutSeconds` | `wait` | Default `0` (no timeout) |

Cursor-only:

| Parameter | Used for | Notes |
| --- | --- | --- |
| `-CreateChat` | `start` | Create a new chat before the run; `start` JSON includes `chatId` for follow-ups |
| `-ChatId` | `start` | Resume a specific Cursor chat from a prior `-CreateChat` run |
| `-ContinueSession` | `start` | Resume the previous Cursor session |
| `-KeepSandbox` | `start` | Keep Cursor sandbox enabled; default is sandbox disabled |
| `-NoApproveMcps` | `start` | Skip MCP auto-approval |
| `-NoForce` | `start` | Skip force-allow for commands |

OpenCode-only:

| Parameter | Used for | Notes |
| --- | --- | --- |
| `-Title` | `start` | Short stable slug per task thread (e.g. `fix-auth`); reusing the same slug in the same workspace resumes that OpenCode session |
| `-Session` | `start` | Resume a specific OpenCode session by ID; usually omit and use `-Title` instead |
| `-ContinueSession` | `start` | Resume the latest OpenCode session in the workspace |
| `-Fork` | `start` | Fork the resolved or explicit session while keeping context |
| `-Agent` | `start` | Named OpenCode agent profile |
| `-NoSkipPermissions` | `start` | Skip auto-approving permissions |

## Session Viewer

After starting detached runs, start the viewer and give the user the returned JSON `url`. It is a read-only window over the runs you own. Continue using `status`, `tail`, and `wait` for scripted management.

## Permissions

The detached scripts run headless with full autonomous permissions by default. Pass `-NoForce`, `-NoApproveMcps`, or `-KeepSandbox` on Cursor runs, or `-NoSkipPermissions` on OpenCode runs, only when you intentionally need a restricted run.

## Model Names

Always discover model names live before choosing for the user or asking the user to choose.

```powershell
cursor-agent models
opencode models
```

Cursor model IDs are account-specific strings such as `auto`, `gpt-5.2`, or provider-flavored names without a `provider/model` prefix. OpenCode expects the exact `provider/model` string printed by `opencode models`. Do not rely on examples from memory or docs when a model name matters.

If the user did not specify a model, apply Tyler's defaults when the live model list contains the matching ID:

- Cursor: use Composer 2.5, usually `composer-2.5`.
- OpenCode implementation with an explicit plan already laid out for the model: use DeepSeek V4 Pro, usually `opencode-go/deepseek-v4-pro`.
- OpenCode implementation where the plan is more aqueous, ambiguous, or still being shaped: use Kimi 2.7 Code, usually `opencode-go/kimi-k2.7-code`.

If the preferred ID is missing from the live model list, ask one concise plain-text question for the desired model ID. If the user has explicitly asked for autonomy, choose the closest available model from the live list and state the choice.

## Multiline Prompts

Use single-quoted here-strings for literal prompts, then pass them with `-Prompt` on `start`. Keep the closing `'@` on its own line. Prefer `@' ... '@` over `@" ... "@` when the prompt contains literal `$env:...`, quotes, apostrophes, JSON snippets, or backticks.

For long or reused prompts, use `-PromptFile` instead of `-Prompt`.

## Continue Or One-Off

Continue when the subagent already inspected the same code, the task is a follow-up on its prior diff, or the transcript contains constraints that are expensive to restate.

- **Cursor:** `-CreateChat` on the first run, then `-ChatId` from that run's `start` JSON. `-ContinueSession` only when the previous Cursor session is unambiguous.
- **OpenCode:** pass the same `-Title` slug on each follow-up (e.g. `-Title fix-auth`). Use a new slug for a new thread. Omit `-Title` only for one-offs; the default is the run ID.

Use a one-off when you want an independent opinion, the task is small enough to fully specify in one prompt, the prior conversation may contain wrong assumptions, or the new task has a different goal, provider, or worktree.

For cross-provider checks, prefer one-off prompts for the first pass. Continue only after choosing that provider's thread as the working thread.

## Practical Guardrails

- Ask subagents to return file paths, commands run, and residual risk.
- Tell subagents whether they may edit files; default to review-only when comparing agents.
- Avoid running two write-enabled agents in the same worktree at the same time.
- If a run fails on config, cache, auth, or session DB writes, rerun with normal filesystem access rather than changing the prompt.
