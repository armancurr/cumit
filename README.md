# cumit

Writes a Conventional Commit message for your changes using OpenCode's free models (through `@opencode-ai/sdk`), then commits.

```
$ cumit
feat(api): add health check endpoint
✓ a1b12d3
```

## Install

```sh
bun install && bun link
```

Requires `opencode` on your `PATH`.

## Usage

| | |
|---|---|
| `cumit` | generate the message → `enter` commit · `e` edit · `esc` cancel |
| `cumit -m` | pick a different model (also shown on first run) |
| `cumit -y` | commit without asking |
| `cumit -p` | only print the message |

If nothing is staged, `cumit` stages everything first and unstages it again if you cancel.
If a git hook rejects the commit, `cumit` prints the error plus a one-line `claude` command (copied to your clipboard) that hands the error to Claude Code to fix.
The model you pick is saved to `~/.config/cumit/config.json`.
If `claude` is on your `PATH`, `claude/haiku` is also offered: it runs Claude Code's own `claude -p` with Haiku at low effort and no tools, billed to your Claude plan.
