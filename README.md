# cli-subagents

Codex skill for Windows. Delegates work to **Cursor Agent** and **OpenCode** via PowerShell — detached runs, log files on disk, and a local viewer at `http://127.0.0.1:49377`.

Requires PowerShell, Node.js, `cursor-agent`, and `opencode`.

```
scripts/          cursor-subagent.ps1, opencode-subagent.ps1, start-viewer.ps1
viewer/           session viewer (Node, no deps)
SKILL.md          agent instructions; swap the model defaults for yours
```

Install into your Codex skills path, e.g. `~/.codex/skills/cli-subagents/`.

Run folders land in `<workspace>/.codex-subagents/` (gitignored in your projects). Viewer runtime state goes in `.viewer-runtime/` here.
