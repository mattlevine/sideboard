import { z } from 'zod';
import {
  createPilotRpcExecutors,
  PILOT_TOOL_DESCRIPTIONS,
  type PilotRpcExecutors,
} from '../agent-rpc/pilot-tools.js';
import {
  AGENT_RPC_CLAUDE_SDK_SERVER,
  AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS,
} from '../agent-rpc/protocol.js';
import type { AgentRpcConnect } from '../agent-rpc/metadata.js';
import { COMPUTER_USE_ACTIONS, COMPUTER_USE_CAPTURE_FIELDS } from '../computer-use/computer-use.js';

type ToolFn = (
  name: string,
  description: string,
  schema: unknown,
  handler: (
    args: Record<string, unknown>,
    extra: unknown,
  ) => Promise<{ content: Array<{ type: 'text'; text: string }> }>,
) => unknown;

type CreateSdkMcpServerFn = (opts: {
  name: string;
  version?: string;
  timeout?: number;
  tools: unknown[];
}) => unknown;

function textResult(text: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text }] };
}

export function createClaudePilotSdkServer(
  createSdkMcpServer: CreateSdkMcpServerFn,
  tool: ToolFn,
  opts: { cwd: string; rpc: AgentRpcConnect; threadId?: string | null },
): { server: unknown; exec: PilotRpcExecutors } {
  const exec = createPilotRpcExecutors(opts);
  const server = createSdkMcpServer({
    name: AGENT_RPC_CLAUDE_SDK_SERVER,
    version: '1.0.0',
    // Not the hold bound: the executors return `stillRunning` at the hold. The
    // CLI counts sleep in this timeout, so a short one fails a wait on wake.
    timeout: AGENT_RPC_CLAUDE_SDK_TOOL_TIMEOUT_MS,
    tools: [
      tool(
        'present_artifact',
        PILOT_TOOL_DESCRIPTIONS.present_artifact,
        {
          title: z.string(),
          type: z.enum(['html', 'svg', 'markdown', 'react', 'log']),
          content: z.string(),
          artifact_id: z.string().optional(),
          status: z.enum(['running', 'ok', 'failed', 'idle']).optional(),
          phase: z.string().optional(),
          mode: z.enum(['append', 'replace']).optional(),
        },
        async (args) => textResult(await exec.present_artifact(args as Record<string, unknown>)),
      ),
      tool(
        'wait_for_job',
        PILOT_TOOL_DESCRIPTIONS.wait_for_job,
        { id: z.string() },
        async (args) => textResult(await exec.wait_for_job(args as Record<string, unknown>)),
      ),
      tool(
        'stop_job',
        PILOT_TOOL_DESCRIPTIONS.stop_job,
        { id: z.string(), reason: z.string().optional() },
        async (args) => textResult(await exec.stop_job(args as Record<string, unknown>)),
      ),
      tool(
        'computer_use',
        PILOT_TOOL_DESCRIPTIONS.computer_use,
        {
          action: z.enum(COMPUTER_USE_ACTIONS),
          x: z.number().optional().describe('Screen x in points, not PNG pixels'),
          y: z.number().optional().describe('Screen y in points, not PNG pixels'),
          text: z.string().optional(),
          key: z.string().optional(),
          modifiers: z.array(z.string()).optional().describe('command, shift, option, control'),
          dx: z.number().optional().describe('Horizontal scroll in points. Positive is right'),
          dy: z.number().optional().describe('Vertical scroll in points. Positive is down'),
          evidence: z
            .enum(['before', 'after'])
            .optional()
            .describe(COMPUTER_USE_CAPTURE_FIELDS.evidence),
          label: z.string().optional().describe(COMPUTER_USE_CAPTURE_FIELDS.label),
          window: z.string().optional().describe(COMPUTER_USE_CAPTURE_FIELDS.window),
        },
        async (args) => textResult(await exec.computer_use(args as Record<string, unknown>)),
      ),
    ],
  });
  return { server, exec };
}
