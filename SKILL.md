---
name: cli-subagents
description: Use when Codex should delegate work to cursor-agent or opencode as external subagents, especially to compare providers, run one-off reviews, continue prior CLI conversations, discover current model IDs, pass multiline PowerShell prompts, or grant autonomous CLI permissions.
metadata:
  short-description: Run Cursor Agent and OpenCode as subagents
---

# CLI Subagents

Use this skill to own external coding agents through `cursor-agent` and `opencode` from PowerShell. Treat the CLIs as drift-prone: before relying on exact flags, check local help.

Always start the session viewer when using this skill so the user can watch the subagent runs you start. Give them the returned `url` in your update or final answer.

```powershell
cursor-agent --help
cursor-agent --version
opencode --help
opencode run --help
opencode --version
```

## Subagent Pattern

Use a clear output contract, an explicit workspace, and the exact model IDs reported by the local CLI.

```powershell
$root = (Get-Location).Path
$prompt = @'
You are a subagent working for Codex.

Task:
- Inspect the current repo for the requested issue.
- Make changes only if explicitly asked.
- Return concise findings with file paths and commands run.
- Do not commit.
'@

cursor-agent --print --output-format text --workspace $root --model auto --trust --force "$prompt"
opencode run --dir $root --model <provider/model> --dangerously-skip-permissions "$prompt"
```

When asking multiple agents to write files, give each one a separate worktree or non-overlapping scope. For independent review, keep the prompt minimal so the second agent is not biased by the first agent's conclusion.

## Detached Runs

For implementation, deep review, or any task that may run long, prefer the bundled detached-run scripts instead of invoking the CLIs directly. They create a repo-local run folder under `.codex-subagents`, write `prompt.md`, `stdout.log`, `stderr.log`, `meta.json`, and a per-run `runner.ps1`, then return JSON with the PID and paths.

Script paths use `$skillRoot`, the folder containing this skill's `SKILL.md`.

```powershell
$root = (Get-Location).Path
$skillRoot = (Resolve-Path '.').Path   # cwd is the skill folder; or set $skillRoot to the install path

$prompt = @'
Implement the agreed plan. Return files changed, commands run, and residual risk.
'@

& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action start -Workspace $root -Prompt $prompt
& (Join-Path $skillRoot 'scripts\cursor-subagent.ps1') -Action start -Workspace $root -Prompt $prompt
& (Join-Path $skillRoot 'scripts\start-viewer.ps1') -Workspace $root -NoOpen
```

Manage a run with the same script:

```powershell
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action status -Workspace $root -RunId <runId>
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action tail -Workspace $root -RunId <runId> -TailLines 120
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action wait -Workspace $root -RunId <runId> -TimeoutSeconds 300
& (Join-Path $skillRoot 'scripts\opencode-subagent.ps1') -Action stop -Workspace $root -RunId <runId>
```

Omit `-RunId` for `status`, `tail`, `wait`, or `stop` only when the latest run in that workspace is definitely the intended run. A quiet long-running process is not dead by itself; check `status`, then `tail`, then wait or stop deliberately.

Treat `tail` as a log inspection command, not proof of streaming output. In local testing, Cursor and OpenCode both wrote the useful final answer to `stdout.log` at completion for plain-text runs. OpenCode may write status lines or tool output to `stderr.log` during or after a run, but an empty `stdout.log` while `status.running` is `true` is normal. Use `status` for liveness and `wait` for completion; read `stdout.log` as the final subagent answer.

`start` returns JSON with `runId`, `running`, `pid`, `workspace`, `model`, `runDir`, and log paths. Use that `runId` for later actions.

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
| `-ChatId` | `start` | Resume a specific chat with `--resume` |
| `-CreateChat` | `start` | Create a new chat before the run |
| `-ContinueSession` | `start` | Resume the previous Cursor session with `--continue` |
| `-KeepSandbox` | `start` | Keep Cursor sandbox enabled; default is sandbox disabled |
| `-NoApproveMcps` | `start` | Skip `--approve-mcps` |
| `-NoForce` | `start` | Skip `--force` |

OpenCode-only:

| Parameter | Used for | Notes |
| --- | --- | --- |
| `-Title` | `start` | OpenCode session title; defaults to the run ID |
| `-Session` | `start` | Resume a specific OpenCode session |
| `-ContinueSession` | `start` | Resume the latest OpenCode session |
| `-Fork` | `start` | Fork an OpenCode session while keeping context |
| `-Agent` | `start` | Named OpenCode agent profile |
| `-NoSkipPermissions` | `start` | Skip `--dangerously-skip-permissions` |

## Session Viewer

After starting detached runs, start the bundled viewer and give the user its URL. The viewer is a read-only window over the runs you own: live status plus `stdout.log`, `stderr.log`, `prompt.md`, and run metadata from `.codex-subagents`.

```powershell
& (Join-Path $skillRoot 'scripts\start-viewer.ps1') -Workspace $root -NoOpen
```

Use the returned JSON `url` in the user update or final answer. Continue using `status`, `tail`, and `wait` for scripted management.

| Parameter | Notes |
| --- | --- |
| `-Workspace` | Initial path in the viewer; defaults to the current directory |
| `-Port` | Default `49377` |
| `-NoOpen` | Start the server without opening a browser tab |

## Permissions

Cursor Agent:

```powershell
cursor-agent --print --workspace $root --model <cursor-model> --trust --force "$prompt"
```

- `--print` runs headless and has write/shell tools available.
- `--trust` trusts the workspace in headless mode.
- `--force` or `--yolo` force-allows commands unless explicitly denied.
- Add `--sandbox disabled` only when the task needs Cursor's sandbox off.
- Add `--approve-mcps` when MCP prompts would otherwise block unattended work.

Maximum autonomous form:

```powershell
cursor-agent --print --workspace $root --model <cursor-model> --trust --force --sandbox disabled --approve-mcps "$prompt"
```

OpenCode:

```powershell
opencode run --dir $root --model <provider/model> --dangerously-skip-permissions "$prompt"
```

- `--dangerously-skip-permissions` auto-approves permissions that are not explicitly denied.
- `--dir` pins the working directory, which matters when Codex is launched elsewhere.
- `--agent <name>` selects a configured OpenCode agent.

To create an OpenCode subagent profile with all tool permissions:

```powershell
opencode agent create `
  --path .opencode/agent `
  --description "repo implementation subagent" `
  --mode subagent `
  --permissions bash,read,edit,glob,grep,webfetch,task,todowrite,websearch,lsp,skill `
  --model <provider/model>
```

The OpenCode `agent create` default is all permissions, but spelling them out makes the intended capability visible in the generated agent file.

## Model Names

Always discover model names live before choosing for the user or asking the user to choose.

```powershell
cursor-agent --list-models
cursor-agent models
opencode models
opencode models --refresh
opencode models --verbose
```

Cursor model IDs are account-specific strings such as `auto`, `gpt-5.2`, or provider-flavored names without a `provider/model` prefix. OpenCode normally expects the exact `provider/model` string printed by `opencode models`. Do not rely on examples from memory or docs when a model name matters; CLIs and accounts change.

If the user did not specify a model, apply Tyler's defaults when the live model list contains the matching ID:

- Cursor: use Composer 2.5, usually `composer-2.5`.
- OpenCode implementation with an explicit plan already laid out for the model: use DeepSeek V4 Pro, usually `opencode-go/deepseek-v4-pro`.
- OpenCode implementation where the plan is more aqueous, ambiguous, or still being shaped: use Kimi 2.7 Code, usually `opencode-go/kimi-k2.7-code`.

If the preferred ID is missing from the live model list, ask one concise plain-text question for the desired model ID. If the user has explicitly asked for autonomy, choose the closest available model from the live list and state the choice.

## Multiline Prompts In PowerShell

Use single-quoted here-strings for literal prompts:

```powershell
$prompt = @'
Review the staged diff.

Focus on:
- real bugs
- missed edge cases
- commands needed to verify

Return only findings, then a short residual-risk note.
'@

cursor-agent --print --workspace $root --model auto --trust --force "$prompt"
opencode run --dir $root --model <provider/model> --dangerously-skip-permissions "$prompt"
```

Use a file when the prompt is long or reused:

```powershell
$prompt = Get-Content .\subagent-prompt.md -Raw
```

Keep the here-string closing marker (`'@`) at the start of its own line.
Pass `"$prompt"` to the CLI so PowerShell sends the whole multiline value as one argument. Prefer `@' ... '@` over `@" ... "@` when the prompt contains literal `$env:...`, quotes, apostrophes, JSON snippets, or backticks that should reach the agent unchanged.

## Continuing Conversations

Use explicit IDs when context matters; use `--continue` only when "the previous session" is unambiguous.

Cursor Agent:

```powershell
$chatId = cursor-agent create-chat
cursor-agent --print --workspace $root --model auto --trust --force --resume $chatId "$prompt"
cursor-agent --print --workspace $root --model auto --trust --force --continue "$prompt"
```

- `create-chat` returns a chat ID that can be reused with `--resume <chatId>`.
- `--continue` resumes the previous session.
- `cursor-agent ls` and `cursor-agent resume` are useful for interactive selection/resume.

OpenCode:

```powershell
opencode run --dir $root --title "task-slug" --model <provider/model> "$prompt"
opencode session list --max-count 10 --format json
opencode run --dir $root --session <sessionId> --model <provider/model> "$prompt"
opencode run --dir $root --continue --model <provider/model> "$prompt"
opencode run --dir $root --session <sessionId> --fork --model <provider/model> "$prompt"
```

- `--session <sessionId>` resumes a named OpenCode session.
- `--continue` resumes the latest OpenCode session.
- `--fork` reuses context while branching the conversation.
- `opencode export <sessionId> --sanitize` is useful when a transcript needs to be inspected or shared.

## Continue Or One-Off

Continue a conversation when the subagent already inspected the same code, the task is a follow-up on its prior diff, or the transcript contains constraints that are expensive to restate.

Use a one-off when you want an independent opinion, the task is small enough to fully specify in one prompt, the prior conversation may contain wrong assumptions, or the new task has a different goal/provider/worktree.

For cross-provider checks, prefer one-off prompts for the first pass. Continue only after choosing that provider's thread as the working thread for a coherent implementation or deeper investigation.

## Practical Guardrails

- Ask subagents to return file paths, commands run, and residual risk.
- Tell subagents whether they may edit files; default to review-only when comparing agents.
- Avoid running two write-enabled agents in the same worktree at the same time.
- Use JSON output modes for scripted parsing: Cursor has `--output-format json|stream-json`; OpenCode has `--format json`.
- If a command fails on config, cache, auth, or session DB writes, rerun with normal filesystem access rather than changing the prompt.
