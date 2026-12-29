# claude-delegate-mcp

A stdio MCP server with one tool, `claude`. It lets a Codex or Antigravity session ask Claude for a one-shot, read-only second opinion.

## What a call may do

- Claude runs in restricted mode with `Read`, `Glob`, `Grep`, `WebSearch` and `WebFetch`, an empty MCP configuration, and an ephemeral session. [Child process options](src/claude.ts)
- The server validates arguments, checks whether it was started by another leg, then resolves `cwd` and `add_dirs` before running Claude. A leg is an AI session started by a delegation server. Relative paths in either field start at the server's working directory. Each resolved path must be that directory or a descendant. [Call handling](src/server.ts)
- The server marks the child with `AI_LEG_DEPTH=1`. A non-empty marker in the server's environment or in an ancestor process's environment makes the server refuse delegation. On Linux the server reads ancestor environments through `/proc`. [Depth check](src/leg-depth.ts)
- The timeout defaults to 20 minutes and has a 30 minute cap.

## Receipts

Each call appends a JSON line to `~/.local/state/claude-delegate/receipts.jsonl`. Set `CLAUDE_DELEGATE_STATE_DIR` to choose a different directory. New receipt files use mode `0600`.

Receipts contain the event timestamp, status, reason, server working directory and any resolved child directories. When Claude returns a result, the receipt also records the resolved model and duration. Receipt logging excludes prompts, responses, and stderr. [Receipt writer](src/server.ts)

## Build and test

```sh
npm ci && npm run build
npm test
```

Register `node /path/to/claude-delegate-mcp/dist/index.js` as a stdio MCP server in the calling harness.

## Withdrawing it

Remove the server's entry from the harness that registers it.
