# Agent RPC

Sideboard’s agent-facing control plane is JSON-RPC 2.0 over a **loopback
WebSocket**, owned by the desktop host (the same process that drains agent
queues and owns Dev-script children).

This is the Orca-shaped split: one runtime process, live RPC, clients
discover it from a metadata file. It is **not** MCP. Injected `sideboard
mcp` stdio remains for Codex and for Claude/OpenCode orchestration. Claude
worktree turns use the Agent SDK runner; OpenCode loads a native plugin.
Cursor worktree and Cursor orchestration attach when the desktop pid is live.

See [`.claude/skills/agent-rpc/SKILL.md`](../../.claude/skills/agent-rpc/SKILL.md)
for the migration rulebook.

## Why not MCP for new agent methods

MCP stdio is a child of the harness. It cannot own Electron children, and
MCP clients kill tool calls around 60s (`wait_for_turn` / `wait_for_job`
return at 45s and the model loops). A held WebSocket call streams
`runtime.progress` notifications to the harness hook while it waits.

## Transports

| Client | Transport | Auth |
|--------|-----------|------|
| Cursor worktree `customTools` | `ws://127.0.0.1:<port>/agent-rpc` | Upgrade query `authToken` plus the same token on every request |
| Cursor orchestration `customTools` | same | same |
| Claude worktree Agent SDK | same (in-process `createSdkMcpServer`) | same |
| OpenCode plugin `tool()` | same (global WebSocket in the plugin) | same |
| Codex / Claude·OpenCode orchestration | Injected MCP stdio (legacy) | Process isolation |
| Future mobile / `serve` | Same protocol, not bound yet | Do not bind `0.0.0.0` in this slice |

Discovery: `{appDataDir}/agent-runtime.json` (mode `0600`), written when
the RPC server starts, removed on stop if this pid still owns the file.
Readers (`agentRpcConnectFromMetadata`) also require the recorded pid to be
alive: a file left by a crashed desktop must put the agent back on injected
MCP, not strip its tools. `AgentRpcServer.close()` unlinks the file
synchronously before closing sockets so Electron `will-quit` need not await.

## Pilot methods

| RPC | Native tool | MCP |
|-----|-------------|-----|
| `runtime.ping` | (not a model tool) | — |
| `ui.presentArtifact` | `present_artifact` (Cursor/OpenCode); `mcp__sideboard_rpc__present_artifact` (Claude SDK) | omitted when `SIDEBOARD_AGENT_RPC_NATIVE=1` |
| `job.wait` | `wait_for_job` / `mcp__sideboard_rpc__wait_for_job` | omitted on that harness MCP |
| `job.stop` | `stop_job` / `mcp__sideboard_rpc__stop_job` | omitted on that harness MCP |
| `turn.wait` | `wait_for_turn` (Cursor orchestration `customTools`) | omitted on that harness MCP (`shouldRegisterMcpWaitForTurn`) |
| `computer.act` | `computer_use` (Cursor/OpenCode); `mcp__sideboard_rpc__computer_use` (Claude SDK) | omitted when `SIDEBOARD_AGENT_RPC_NATIVE=1` |

`job.wait`, `job.stop`, and `computer.act` require an absolute worktree `cwd` in params
(the desktop's own cwd is `/` when packaged). A screenshot is only the frontmost
window of `window` (process name, default `Electron`); `full: true` is the whole
display, and a missing window is an error, never a full-display fallback. The
result includes point `width`, `height`, `scale`, the window's `windowId`, and
its screen `origin`. When the window is another worktree's Dev Electron, the
result says so. Click and scroll `x` and `y` are points in that window image
(divide a PNG pixel by `scale`). The host finds the window again (by `windowId`
when passed, which fails if it is gone, or else by `window`) and adds its
current origin. It refuses a point outside the window, or one where another
layer-0 window is on top (`screencapture -l` draws a covered window cleanly, so
the image does not show the cover). With `full: true` they are screen points. Scroll posts a wheel event at that point. `job.wait` and `turn.wait`
hold until `stillRunning` is false or `AGENT_RPC_JOB_HOLD_MAX_MS` (120s),
then return `stillRunning: true` and the model calls again. Each waiter slice
gets at most the time left, and the handler stops waiting for a slice at the
deadline (a late slice's log lines go out with the next wait). The harness
hook also bounds the call on its own timers: past the hold plus
`AGENT_RPC_HOLD_REPLY_MARGIN_MS` (130s total) it returns `stillRunning: true`
itself; other methods error after `AGENT_RPC_CALL_GUARD_MS` (60s). That hook
guard is the real bound. The Claude CLI's per-server tool timeout counts
wall-clock time with the Mac asleep, so a lid closed mid-hold made a 180s
timeout due the instant the Mac woke, before any reply could arrive. It is
now a last resort (`AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS`, 24h). The cap sits
under the Cursor runner's stream-idle guard (`CURSOR_STREAM_IDLE_MS`, 180s);
every `runtime.progress` slice also bumps that guard via
`sideboardCursorRpcTools({ onProgress })` and emits a partial `tool_result`
so the log pane updates during the hold. MCP `wait_for_job` / `wait_for_turn`
stay 45s for unmigrated harnesses.

Each waiter slice moves the job's log cursor, so a held `job.wait` collects
them (`mcp/job-delta.ts`): the reply's `delta`, and each progress result's,
covers every new line of the hold so far, capped once.

Every job read, held or not, MCP or `detached-job.cjs wait`, reports where its
lines sit in the log: `fromLine` up to `toLine` (kept when a stored result is
clipped). Both readers share one cursor (`present.cursor`), counted in log
lines, and a job's log is appended to across restarts, so reads never overlap.
The desktop log pane places job output by that position and never by its text:

- `lib/artifact-log.ts` builds one chunk per tool call. A call's later result
  from the same first line replaces its chunk; any other read appends.
- `lib/job-log-follow.ts` adds the log file's lines after the last `toLine` the
  pane has, so it can neither repeat nor skip around a note.
- Text with no position (`present_artifact`, a diagnostic such as a missing
  job) is skipped when the pane already ends with it, which is how a delta the
  agent forwards through `present_artifact` shows once. It is the one match by
  text: that call carries no position.
- A wait with no new lines carries the log's tail, which a pane that already
  has a placed read leaves out.

A model often puts several `wait_for_job` calls for one job in one reply.
Claude runs tools one at a time unless they are read-only, so the Claude SDK
`wait_for_job` sets `readOnlyHint` (MCP `wait_for_job` and `wait_for_turn`
already do): the batch runs at once. The executors hold for the first call and
answer each other call on that running job right away, reading no log lines, so
the turn is held once. Those replies carry `duplicate: true`: they are not a
reading of the job, so a reader picking its status (the log pane) skips them.
A harness that sends a batch one call at a time still
holds once per call.

Follow-up: the Lead's settings tools (`get_settings`, `set_setting`,
`get_setup_guide`; [safety.md](safety.md) "Settings the Lead changes") are
orchestration MCP only. They move here once a call carries a verified
orchestrator identity: `set_setting` raises its card on the calling chat, and
`ctx.threadId` is not set on RPC calls today.

A harness hook that cannot reach the socket returns `{ ok: false, error }`
as the tool result; it never throws into the runner.

## Where to change what

| Change | Start here |
|--------|------------|
| Protocol / framing / version | `packages/core/src/agent-rpc/protocol.ts` |
| Metadata file | `packages/core/src/agent-rpc/metadata.ts` |
| Method handlers | `packages/core/src/agent-rpc/handlers.ts` |
| WebSocket server | `packages/core/src/agent-rpc/server.ts` |
| Client (harness hooks) | `packages/core/src/agent-rpc/client.ts` |
| Cursor native tools | `packages/core/src/agent-rpc/cursor-tools.ts` |
| Shared execute() | `packages/core/src/agent-rpc/pilot-tools.ts` |
| OpenCode plugin | `packages/core/src/agent-rpc/opencode-hook.ts` |
| Claude runner | `packages/core/src/agents/claude-runner.ts` |
| Desktop listen / quit | `apps/desktop/src/main/desktop-host.ts` |
| Legacy MCP | `packages/core/src/mcp/server.ts` |
