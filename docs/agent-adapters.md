# Agent adapters

Sideboard talks to coding agents through a small `AgentAdapter` interface in `@sideboard-ai/core`. Adding an agent is mostly: implement the adapter, register it, extend `AgentKind`.

## Interface

Defined in [`packages/core/src/agents/types.ts`](../packages/core/src/agents/types.ts):

```ts
export interface AgentAdapter {
  kind: AgentKind;
  detect(): Promise<AgentStatus>;
  buildTurn(thread: Thread, input: string | AgentTurnInput): Promise<TurnCommand>;
  parseEvent(line: string): AgentEvent | AgentEvent[] | null;
  resolveSessionId(worktreePath: string, cached: string | null): Promise<string | null>;
  buildAttach(thread: Thread): Promise<AttachCommand>;
  listLinearIssues?(repoPath: string): Promise<IssueInfo[]>; // optional
}
```

| Method | Purpose |
|--------|---------|
| `detect` | Report installed / authenticated for `sideboard detect` |
| `buildTurn` | Spawn command for a non-interactive turn (file, args, cwd, optional stdin/env) |
| `parseEvent` | Map one stdout/stderr line → `AgentEvent`(s) for the board / store. Nested subagent streams set `parentId` to the parent tool id (`task` / `Agent` / `spawn_agent`). |
| `resolveSessionId` | Resume the same native session when possible |
| `buildAttach` | Interactive CLI attach (`sideboard attach`) — same session when possible |
| `listLinearIssues` | Optional Linear MCP bridge for ticket sources |

Reference implementations:

- Claude Code — `packages/core/src/agents/claude.ts`
- Codex — `packages/core/src/agents/codex.ts`
- OpenCode — `packages/core/src/agents/opencode.ts`
- Cursor / Grok Build (SDK) — `packages/core/src/agents/cursor.ts` (user-installed `@cursor/sdk`, not packed in Sideboard). Cursor was renamed Grok Build on 2026-11-30; the SDK package, `CURSOR_API_KEY`, and the `cursor` kind keep the old name.
- Brightsy (optional; Sideboard runs its tool loop in `brightsy-runner.ts`) — `packages/core/src/agents/brightsy.ts`

## Support matrix

A new CLI is supported when this row is filled. Sideboard does not guess the blank cells. Repo skills (`.claude/skills/`) are loaded for every harness that reads them; they are not copied into a workspace store.

| Agent | Session resume | MCP | Model | Cost |
|--------|----------------|-----|-------|------|
| Claude Code | `resolveSessionId` | Sideboard injects its MCP into the turn | Account default unless the chat pins one | Turn `costUsd` from `modelUsage`. A session total is stored as `sessionCostUsd` and converted to a turn delta |
| Codex | `resolveSessionId` | Sideboard injects its MCP into the turn | Account default unless the chat pins one | Tokens on `turn.completed`. That stream has no dollars |
| OpenCode | `resolveSessionId` | Sideboard injects its MCP into the turn | Account default unless the chat pins one | `cost` on steps |
| Cursor (Grok Build) | SDK create / resume / send in `cursor-runner.ts` | Sideboard injects its MCP into the SDK turn | Account default unless the chat pins one. Fitted to the account's `Cursor.models.list()` each turn: a model or param the plan lacks moves to one it has (`cursor-model-fallback.ts`) | Stream is tokens. After the turn, `agent.getUsage()` fills `costUsd` when the account’s billing API answers |
| Brightsy | None: the API is stateless. Each turn resends history with its tool calls and results (`brightsy-history.ts`) | The runner is the MCP client: Sideboard's MCP, Brightsy's, registered servers, `~/.brightsy/mcp.json` | The chat's agent or model target | `usage` per request, with dollars |
| ACP (Gemini CLI, Copilot CLI, Antigravity CLI) | `session/load` only when `initialize` reports `loadSession`. Otherwise the runner starts a new session and replays the prior transcript (newest 16,000 characters). The process does not stay alive between turns | Sideboard MCP is passed on `session/new` and `session/load` | Harness default. `session/new` has no model field, so a pinned model is not sent | Token counts only when the prompt result includes `usage`. No dollars. No `attach` |

ACP harnesses are rows in `ACP_HARNESSES` (`packages/core/src/agents/acp-harness.ts`): `gemini --acp`, `copilot --acp --stdio`, and `agy acp`. Gemini and Copilot install with npm. Antigravity installs with Google's curl script into `~/.local/bin`, which `ensureAgentPath` already puts on PATH. Its sign-in is in the OS keyring, so detect counts `~/.gemini/antigravity-cli/` (written once `agy` has run), `AGY_ADC_AUTH=true`, or `GEMINI_API_KEY` with `"modelProvider": "gemini"` in that folder's `settings.json`. A wrong guess shows up as the ACP `Authentication required` error on the turn.

Transient runner failures (network, a dead Node process, a stale resume id) retry once. Cursor stream cutoffs resume up to 3 times (`CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT`). Auth, quota, and “the model refused” do not. `wait_for_turn` and `get_turn_result` return `failureClass` (`auth`, `quota`, `refused`, `timeout`, `runner`, `other`) so a coordinator does not parse the error text. See `shouldRetryFailedAgentTurn` and `classifyTurnFailure` in `packages/core/src/agents/error-detail.ts`.

## Brightsy

Brightsy's agent runs on its server, so Sideboard runs the tool loop itself. `brightsy-runner.ts` posts to `POST {endpoint}/api/v1beta/agent/{agentId}/chat/completion` with `messages`, `tools` (OpenAI function schema), `context`, and `mode` (`agent`, or `plan` in Plan mode; a model target adds `model` to agent `default`). `ask` mode refuses to write, so it is not used. When the model calls one of these tools the response ends with `finish_reason: tool_calls`; the runner runs it and posts again with `role: "tool"` messages. Brightsy's own tools run inside the same response.

- **Tools.** `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash` with Claude Code's argument names (`brightsy-local-tools.ts`), so cards and diffs are the shared ones. MCP tools are `mcp__<server>__<tool>`. A checkout's `.brightsy/mcp.json` is not loaded: repository content must not start a process.
- **Permissions.** [safety.md](system/safety.md). Asks use `claudePermissionResult` → Agent RPC `permission.ask`.
- **Stop.** SIGTERM aborts the request and kills the running command's process group.
- **Size.** Every request carries the conversation, so `brightsy-budget.ts` bounds it: history is at most 160,000 characters of JSON and a request 320,000, image data aside (the latest two image messages are kept). Older tool output is cut first, then older steps are dropped, and a call is never separated from its result. The model sees up to 30,000 characters of one result, and a turn has up to 200 tool rounds.
- **CLI.** `brightsy` is still the login, the target list, and the attach terminal.

## Checklist for a new agent

1. Add the kind to `AgentKind` in `packages/core/src/types/thread.ts`.
2. Create `packages/core/src/agents/<name>.ts` implementing `AgentAdapter`.
3. Register it in `packages/core/src/agents/index.ts` (`adapters` map + exports).
4. Wire any CLI flags / desktop agent picker that enumerate kinds.
5. Add unit tests next to the adapter (`*.test.ts`) for `parseEvent` / detect stubs.
6. Document install + auth in the root README under **Agent CLIs**.
7. Add a row to the [support matrix](#support-matrix): session resume, who injects MCP, who picks the model, and whether the CLI reports tokens, dollars, both, or neither.

## Guidelines

- Prefer shelling out to the vendor’s official CLI or SDK; don’t scrape private UIs.
- Cursor is the only adapter that owns create/resume/send (`cursor-runner.ts`). Transient `CursorAgentError.isRetryable` / `Network request failed` is retried there. A custom-tool throw, an oversized tool result, or any other non-auth run error is handed back to the same agent once (`cursor-tool-guard.ts`) so it can continue with a smaller read — do not fail the turn on the first tool error. CLI agents (Claude, Codex, OpenCode) already retry inside the vendor process — do not wrap `buildTurn` / `execa` in that same transport retry. Brightsy has no vendor process, so `brightsy-loop.ts` retries a request once (429, 502–504, or no response) and refreshes the login once on 401.
- Keep mechanical control on Sideboard’s CLI/MCP; the adapter owns turn spawn + session resume.
- Chat-only agents (no local file edits) are fine — document that limitation in the support matrix.
- Use `permissionMode()` from `types.ts` when the agent supports plan / autonomy modes.
- Map usage to Claude-shaped `TokenUsage` (`inputTokens` uncached; cache extra). OpenAI-shaped CLIs (Codex, Brightsy) use `fromInclusiveInputUsage` — do not add cache or reasoning on top of inclusive totals.
- When the agent CLI reports turn-scoped USD (`modelUsage.*.costUSD` on Claude — not session-cumulative `total_cost_usd` after `--resume` — `cost` on OpenCode steps / Brightsy usage), set `TokenUsage.costUsd`. If Claude only gives `total_cost_usd`, attach it as `sessionCostUsd` too and convert to a turn delta in `withTurnScopedCost` (spawn). Codex `turn.completed` is tokens-only on the JSONL stream Sideboard reads. Cursor stream `usage` messages are tokens-only; after each turn the runner best-effort calls `agent.getUsage()` when the billing API is available for the account.
- Claude Code **plan** remaining (5-hour / weekly / per-model) is not `TokenUsage`. `getClaudePlanUsage` reads the local Claude login and returns percentages only. Show it on every open worktree or orchestration chat (account-level). Hide the meter when the account is API-key-only or the fetch fails — do not invent numbers. Use `httpFetch` (Electron `net.fetch`) — Node undici often fails the oauth usage call the same way Linear does behind a VPN.
- Nested Task / Agent / `spawn_agent` streams should set `parentId` so the board can nest them under the parent tool. Nested stdout is not the parent answer.

## Out of scope for a first PR

- Auto-publishing the agent to npm
- Desktop polish beyond showing the new kind in the picker
- A second remote. The phone app is already the remote ([README](../README.md#phone))
