import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from '../store/paths.js';
import {
  PILOT_TOOL_DESCRIPTIONS,
  PILOT_TOOL_SCHEMAS,
} from './pilot-tools.js';
import { COMPUTER_USE_ACTIONS, COMPUTER_USE_FIELDS } from '../computer-use/computer-use.js';
import { EVIDENCE_SIDES } from '../computer-use/evidence.js';
import { holdElapsedJobResult } from './hold.js';
import {
  AGENT_RPC_CALL_GUARD_MS,
  AGENT_RPC_CWD_ENV,
  AGENT_RPC_HOLD_CLIENT_GUARD_MS,
  AGENT_RPC_TOKEN_ENV,
  AGENT_RPC_TOKEN_QUERY,
  AGENT_RPC_URL_ENV,
} from './protocol.js';

/**
 * OpenCode plugin referenced from `OPENCODE_CONFIG_CONTENT` (`config.plugin`).
 * Do not name a binding `URL` — that shadows the global constructor and
 * `new URL(...)` throws. Uses the runtime's `@opencode-ai/plugin` `tool()`
 * helper and the global WebSocket (Bun / Node 22).
 */
export const OPENCODE_PLUGIN_SOURCE = `import { tool } from "@opencode-ai/plugin"

const RPC_URL = process.env[${JSON.stringify(AGENT_RPC_URL_ENV)}] || ""
const TOKEN = process.env[${JSON.stringify(AGENT_RPC_TOKEN_ENV)}] || ""
const CWD = process.env[${JSON.stringify(AGENT_RPC_CWD_ENV)}] || ""

function jsonResult(value) {
  return JSON.stringify(value)
}

function jsonError(err) {
  return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
}

function socketUrl() {
  const u = new URL(RPC_URL)
  u.searchParams.set(${JSON.stringify(AGENT_RPC_TOKEN_QUERY)}, TOKEN)
  return u.toString()
}

function call(method, params) {
  if (!RPC_URL || !TOKEN) {
    return Promise.resolve(jsonError(new Error("Agent RPC runtime is not running")))
  }
  const held = method === "job.wait"
  const timeoutMs = held ? ${AGENT_RPC_HOLD_CLIENT_GUARD_MS} : ${AGENT_RPC_CALL_GUARD_MS}
  return new Promise((resolve) => {
    let settled = false
    let ws
    let timer
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch {}
      resolve(value)
    }
    // A held wait past its guard is still running, not an error: the model calls again.
    const late = () => held
      ? jsonResult({ ...${JSON.stringify(holdElapsedJobResult(''))}, id: String((params && params.id) || "") })
      : jsonError(new Error("Agent RPC timed out"))
    timer = setTimeout(() => done(late()), timeoutMs)
    ws = new WebSocket(socketUrl())
    const id = Date.now()
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params, authToken: TOKEN }))
    })
    ws.addEventListener("message", (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg && msg.id === id) {
        if (msg.error) done(jsonError(new Error(msg.error.message || "Agent RPC error")))
        else done(jsonResult(msg.result))
      }
    })
    ws.addEventListener("error", () => done(jsonError(new Error("Agent RPC socket error"))))
    ws.addEventListener("close", () => {
      if (!settled) done(jsonError(new Error("Agent RPC socket closed")))
    })
  })
}

function str(description) {
  return tool.schema.string().describe(description)
}

function opt(description) {
  return tool.schema.string().optional().describe(description)
}

export const SideboardRpc = async (ctx) => {
  const cwd = CWD || ctx.worktree || ctx.directory || ""
  const job = (method, args) => call(method, { ...args, cwd })
  return {
    tool: {
      present_artifact: tool({
        description: ${JSON.stringify(PILOT_TOOL_DESCRIPTIONS.present_artifact)},
        args: {
          title: str("Short title shown in the artifact pane header"),
          type: tool.schema.enum(["html", "svg", "markdown", "react", "log"]),
          content: str("html/svg/markdown/react: full document. log: only the new lines."),
          artifact_id: opt("Stable id. Required for type=log."),
          status: tool.schema.enum(["running", "ok", "failed", "idle"]).optional(),
          phase: opt("Progress phase"),
          mode: tool.schema.enum(["append", "replace"]).optional(),
        },
        async execute(args) {
          return call("ui.presentArtifact", args)
        },
      }),
      wait_for_job: tool({
        description: ${JSON.stringify(PILOT_TOOL_DESCRIPTIONS.wait_for_job)},
        args: {
          id: str("Detached job id (same kebab-case id passed to detached-job.cjs start)"),
        },
        async execute(args) {
          return job("job.wait", args)
        },
      }),
      stop_job: tool({
        description: ${JSON.stringify(PILOT_TOOL_DESCRIPTIONS.stop_job)},
        args: {
          id: str("Detached job id"),
          reason: opt("Why the job is being stopped"),
        },
        async execute(args) {
          return job("job.stop", args)
        },
      }),
      computer_use: tool({
        description: ${JSON.stringify(PILOT_TOOL_DESCRIPTIONS.computer_use)},
        args: {
          action: tool.schema.enum(${JSON.stringify(COMPUTER_USE_ACTIONS)}),
          x: tool.schema.number().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.x)}),
          y: tool.schema.number().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.y)}),
          full: tool.schema.boolean().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.full)}),
          windowId: tool.schema.number().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.windowId)}),
          text: opt("Text to type"),
          key: opt("One key: return, tab, escape, arrows, delete, or one character"),
          modifiers: tool.schema.array(tool.schema.string()).optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.modifiers)}),
          dx: tool.schema.number().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.dx)}),
          dy: tool.schema.number().optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.dy)}),
          evidence: tool.schema.enum(${JSON.stringify(EVIDENCE_SIDES)}).optional().describe(${JSON.stringify(COMPUTER_USE_FIELDS.evidence)}),
          label: opt(${JSON.stringify(COMPUTER_USE_FIELDS.label)}),
          window: opt(${JSON.stringify(COMPUTER_USE_FIELDS.window)}),
        },
        async execute(args) {
          return job("computer.act", args)
        },
      }),
    },
  }
}
`;

/** Absolute path of the plugin file. Not placed under a config `plugins/` dir. */
export function writeOpencodeRpcPlugin(): string {
  const pluginDir = join(appDataDir(), 'agent-rpc', 'opencode');
  mkdirSync(pluginDir, { recursive: true });
  const pluginFile = join(pluginDir, 'sideboard-rpc.js');
  if (existsSync(pluginFile)) {
    try {
      if (readFileSync(pluginFile, 'utf8') === OPENCODE_PLUGIN_SOURCE) return pluginFile;
    } catch {
      // rewrite below
    }
  }
  const tmp = `${pluginFile}.${process.pid}.tmp`;
  writeFileSync(tmp, OPENCODE_PLUGIN_SOURCE);
  renameSync(tmp, pluginFile);
  return pluginFile;
}

/** JSON Schema kept so tests can assert the plugin still names the pilot set. */
export const OPENCODE_PILOT_SCHEMAS = PILOT_TOOL_SCHEMAS;
