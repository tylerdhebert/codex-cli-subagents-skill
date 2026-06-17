# cli-subagents

A Codex skill for Windows that delegates work to **Cursor Agent** and **OpenCode** from PowerShell.

Codex kicks off a subagent, walks away, and manages the run with scripts. A local browser viewer lets you watch logs and status while it works.

You need PowerShell, Node.js, and both CLIs installed and authenticated.

## Before you use it

`SKILL.md` is for the agent, not for you. It includes the author's model picks and workflow preferences — replace those with whatever models and defaults you actually use.

Install by copying this folder into your Codex skills directory (e.g. `~/.codex/skills/cli-subagents/`).
