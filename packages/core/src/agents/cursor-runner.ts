#!/usr/bin/env node
/**
 * Thin Node runner that bridges @cursor/sdk into Sideboard's CLI-shaped spawn loop.
 * Reads a JSON turn request from stdin; emits Sideboard AgentEvent NDJSON on stdout.
 *
 * Exit codes: 0 finished, 1 startup/config failure, 2 run failed mid-flight.
 *
 * Uses {@link JsonlLocalAgentStore} instead of the SDK's default SQLite store:
 * Electron's embedded Node (used via ELECTRON_RUN_AS_NODE) lacks `node:sqlite`.
 */
import type { LocalAgentOptions, SDKCustomTool } from '@cursor/sdk';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dropNestedElectronEnvFromProcess } from '../hook/nested-electron-env.js';
import { ensureCursorRipgrepPath } from './cursor-ripgrep.js';
import {
  CURSOR_SDK_INSTALL_HINT,
  cursorSdkHasExpectedExports,
  cursorSdkMissingExportsMessage,
  importCursorSdk,
  resolveCursorSdkRoot,
} from './cursor-sdk-resolve.js';
import {
  closeCursorCatalogTurn,
  openCursorCatalogTurn,
  repairCursorCatalogForResume,
} from './cursor-catalog.js';
import { cursorSdkStoreDir } from './cursor-store.js';
import {
  CURSOR_STREAM_IDLE_MS,
  CURSOR_BUSY_RETRY_DELAY_MS,
  cursorDisallowedTools,
  cursorSendOptions,
  exitWhenFlushed,
  cursorSessionRecoveryMessage,
  isAgentBusyError,
  isUnresumableCursorSession,
  cursorRetryableTransportMessage,
  iterateUntilIdle,
  retryOnceOnRetryableCursorError,
  withCursorLocalHangGuards,
} from './cursor-session.js';
import {
  classifyCursorStreamIdle,
  createCursorStreamToolProgress,
  formatCursorStreamIdleError,
  noteCursorAgentEvent,
  type CursorStreamIdleKind,
} from './cursor-stream-cutoff.js';
import { formatUnknownDetail } from './error-detail.js';
import { slicedReadCustomToolConfig } from './sliced-file-read.js';
import { sideboardCursorRpcTools } from '../agent-rpc/cursor-tools.js';
import { clipAgentEventForEmit } from './tool-result-clip.js';
import {
  cursorRunErrorRecoveryPrompt,
  guardCursorCustomTool,
  shouldReturnRunErrorToAgent,
} from './cursor-tool-guard.js';
import { cancelStaleCursorRuns } from './cursor-stale-runs.js';
import {
  cursorCostOnlyUsageEvent,
  cursorDeltaToEvents,
  cursorSdkMessageToEvents,
  fetchCursorTurnCostUsd,
  type CursorAgentUsageSnapshot,
  type CursorTurnRequest,
} from './cursor-events.js';
import { openCursorModelSwitcher } from './cursor-model-switch.js';
import { createAgentStreamCoalescer } from './cursor-stream-coalesce.js';

// Electron-as-Node already started this process. Drop inherited ELECTRON_*/
// CHROME_* so the Cursor local agent and MCP children do not attach to
// Sideboard.app's GPU/crashpad (HasCustomHostObject / ICU startup crash).
dropNestedElectronEnvFromProcess();

type CursorSdk = NonNullable<Awaited<ReturnType<typeof importCursorSdk>>>;
type StoreCtor = CursorSdk['JsonlLocalAgentStore'];

function emit(event: unknown): void {
  process.stdout.write(`${JSON.stringify(clipAgentEventForEmit(event, process.cwd()))}\n`);
}

/** Durable local agent metadata (Conductor-style JSONL, not SQLite). */
function localAgentStore(
  Store: StoreCtor,
  threadId?: string | null,
): InstanceType<StoreCtor> {
  const root = cursorSdkStoreDir(threadId);
  mkdirSync(root, { recursive: true });
  return new Store(root);
}

async function readStdinJson(): Promise<CursorTurnRequest> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const chunks: string[] = [];
  for await (const line of rl) {
    chunks.push(line);
  }
  const raw = chunks.join('\n').trim();
  if (!raw) throw new Error('cursor-runner: empty stdin (expected JSON CursorTurnRequest)');
  return JSON.parse(raw) as CursorTurnRequest;
}

async function main(): Promise<number> {
  let req: CursorTurnRequest;
  try {
    req = await readStdinJson();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ type: 'stderr', data: message });
    return 1;
  }

  if (!req.prompt?.trim()) {
    emit({ type: 'stderr', data: 'cursor-runner: prompt is required' });
    return 1;
  }
  if (!req.cwd?.trim()) {
    emit({ type: 'stderr', data: 'cursor-runner: cwd is required' });
    return 1;
  }

  const sdk = await importCursorSdk();
  if (!sdk) {
    emit({ type: 'stderr', data: CURSOR_SDK_INSTALL_HINT });
    return 1;
  }
  if (!cursorSdkHasExpectedExports(sdk)) {
    emit({ type: 'stderr', data: cursorSdkMissingExportsMessage(resolveCursorSdkRoot()) });
    return 1;
  }
  const { Agent, CursorAgentError, JsonlLocalAgentStore } = sdk;
  // Local indexing uses rg; asar paths are not executable — pin unpacked/bin/rg
  // (or rg next to the user-installed SDK) before Agent.create.
  ensureCursorRipgrepPath();

  const apiKey = (req.apiKey || process.env.CURSOR_API_KEY || '').trim() || undefined;
  const note = (line: string) => emit({ type: 'stderr', data: line });
  const models = await openCursorModelSwitcher({ request: req, sdk, apiKey, note });
  const mode = req.planMode ? ('plan' as const) : ('agent' as const);
  const storeRoot = cursorSdkStoreDir(req.threadId);
  await openCursorCatalogTurn(storeRoot, note);
  const store = localAgentStore(JsonlLocalAgentStore, req.threadId);
  const isolateSources: NonNullable<LocalAgentOptions['settingSources']> = [];
  // Built-in Read has no offset/limit in the SDK schema — whole files crash
  // the protobuf turn. Custom `read` slices; deny-wins does not apply to MCP.
  // A held wait_for_job emits no stream frames; its progress notifications
  // bump the current turn's activity so iterateUntilIdle does not end the turn.
  let onRpcProgress: () => void = () => {};
  const rpcTools = req.agentRpc
    ? sideboardCursorRpcTools({
        cwd: req.cwd,
        rpc: req.agentRpc,
        threadId: req.threadId,
        includeWaitForTurn: Boolean(req.rpcWaitForTurn),
        onProgress: (params, toolCallId) => {
          onRpcProgress();
          if (!toolCallId) return;
          try {
            emit({
              type: 'tool_result',
              id: toolCallId,
              content: JSON.stringify(params),
              partial: true,
            });
          } catch {
            /* best-effort live log pane */
          }
        },
      })
    : {};
  const rawCustomTools: Record<string, SDKCustomTool> = {
    read: slicedReadCustomToolConfig(req.cwd) as unknown as SDKCustomTool,
    ...(rpcTools as unknown as Record<string, SDKCustomTool>),
  };
  // Throws and oversized payloads stay on the tool result so the model can
  // switch to a smaller read instead of killing the turn.
  const customTools = Object.fromEntries(
    Object.entries(rawCustomTools).map(([name, tool]) => [
      name,
      guardCursorCustomTool(tool, { cwd: req.cwd, name }) as unknown as SDKCustomTool,
    ]),
  );
  const local = withCursorLocalHangGuards({
    cwd: req.cwd,
    store,
    customTools,
    ...(req.isolateAmbientMcp ? { settingSources: isolateSources } : {}),
  });
  // Inline MCP is not persisted on resume — pass every turn (create + resume + send).
  const mcpServers =
    req.mcpServers && Object.keys(req.mcpServers).length > 0
      ? req.mcpServers
      : undefined;
  const createOpts = () => ({
    apiKey,
    model: models.model,
    mode,
    local,
    name: 'Sideboard' as const,
    disallowedTools: cursorDisallowedTools(req.planMode),
    ...(mcpServers ? { mcpServers } : {}),
  });

  const retryTransport = <T>(fn: () => Promise<T>): Promise<T> =>
    retryOnceOnRetryableCursorError(fn, (err) => {
      emit({ type: 'stderr', data: cursorRetryableTransportMessage(err) });
    });

  async function createAgent() {
    return models.withFallback(() => retryTransport(() => Agent.create(createOpts())));
  }

  function resumeAgent(agentId: string) {
    const { name: _name, ...opts } = createOpts();
    return models.withFallback(() =>
      retryTransport(() => Agent.resume(agentId, { ...opts, model: models.model })),
    );
  }

  function promptForNewSession(): string {
    return req.freshPrompt?.trim() || req.prompt;
  }

  async function openAgent(): Promise<{
    agent: Awaited<ReturnType<typeof createAgent>>;
    fresh: boolean;
  }> {
    try {
      if (!req.agentId) return { agent: await createAgent(), fresh: true };
      return { agent: await resumeAgent(req.agentId), fresh: false };
    } catch (err) {
      if (!isUnresumableCursorSession(err)) throw err;
      if (repairCursorCatalogForResume(storeRoot, note) && req.agentId) {
        try {
          return { agent: await resumeAgent(req.agentId), fresh: false };
        } catch (err2) {
          if (!isUnresumableCursorSession(err2)) throw err2;
        }
      }
      emit({
        type: 'stderr',
        data: cursorSessionRecoveryMessage(err, req.agentId),
      });
      return { agent: await createAgent(), fresh: true };
    }
  }

  async function retryAfterBusy(agent: { agentId: string }): Promise<void> {
    const n = await cancelStaleCursorRuns(Agent, agent.agentId, {
      cwd: req.cwd,
      store,
      ...(apiKey ? { apiKey } : {}),
    });
    emit({
      type: 'stderr',
      data:
        n > 0
          ? `Cursor agent had ${n} stale active run(s) — cancelled and retrying`
          : 'Cursor agent busy — retrying send',
    });
    if (CURSOR_BUSY_RETRY_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, CURSOR_BUSY_RETRY_DELAY_MS));
    }
  }

  async function sendPrompt(
    agent: Awaited<ReturnType<typeof createAgent>>,
    prompt: string,
    extra?: { onDelta?: (args: { update: unknown }) => void },
  ) {
    const send = () =>
      agent.send(prompt, { ...cursorSendOptions(mcpServers, mode), model: models.model, ...extra });
    return models.withFallback(async () => {
      try {
        return await retryTransport(send);
      } catch (err) {
        if (!isAgentBusyError(err)) throw err;
        await retryAfterBusy(agent);
        return retryTransport(send);
      }
    });
  }

  type LiveRun = {
    cancel: () => Promise<unknown>;
  };
  let liveRun: LiveRun | null = null;
  let shuttingDown = false;

  const cancelLiveRun = async (): Promise<void> => {
    const run = liveRun;
    liveRun = null;
    if (!run) return;
    try {
      await run.cancel();
    } catch {
      /* best-effort — persisted RUNNING is expired on the next send(force) */
    }
  };

  const onSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.race([
      cancelLiveRun(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, 2_000);
      }),
    ]).finally(() => {
      void closeCursorCatalogTurn().finally(() => exitWhenFlushed(1));
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  async function runTurn(
    agent: Awaited<ReturnType<typeof createAgent>>,
    prompt = req.prompt,
    recoveryLeft = 1,
  ): Promise<number> {
    emit({ type: 'session_id', data: agent.agentId });
    const stream = createAgentStreamCoalescer(emit);
    const activity = { at: Date.now() };
    const bump = (): void => {
      activity.at = Date.now();
    };
    onRpcProgress = bump;

    let usageBefore: CursorAgentUsageSnapshot | null = null;
    try {
      usageBefore = (await agent.getUsage()) as CursorAgentUsageSnapshot;
    } catch {
      /* best-effort — new-run cost may still appear without a before snapshot */
    }

    let lastUsageRunId: string | undefined;
    const toolProgress = createCursorStreamToolProgress();
    const run = await sendPrompt(agent, prompt, {
      onDelta: ({ update }) => {
        bump();
        for (const event of cursorDeltaToEvents(update as never)) {
          noteCursorAgentEvent(toolProgress, event);
          stream.push(event);
        }
      },
    });
    liveRun = run;
    // Set inside the onIdle callback, so keep TS from narrowing it to null.
    let idleKind = null as CursorStreamIdleKind | null;
    try {
      for await (const msg of iterateUntilIdle(
        run.stream(),
        CURSOR_STREAM_IDLE_MS,
        () => {
          idleKind = classifyCursorStreamIdle(toolProgress);
          const failure = formatCursorStreamIdleError(idleKind, req.model);
          // An early end fails the turn so the orchestrator resumes it once.
          emit({
            type: 'stderr',
            data: failure
              ? `Cursor run failed: ${failure}`
              : 'Cursor stream idle after the reply — finishing the turn (SDK stream did not close)',
          });
          void cancelLiveRun();
        },
        activity,
      )) {
        bump();
        const sdkMsg = msg as { type?: string; run_id?: string };
        if (sdkMsg.type === 'usage' && typeof sdkMsg.run_id === 'string' && sdkMsg.run_id.trim()) {
          lastUsageRunId = sdkMsg.run_id.trim();
        }
        for (const event of cursorSdkMessageToEvents(msg as never)) {
          noteCursorAgentEvent(toolProgress, event);
          stream.push(event);
        }
      }
      stream.flush();

      const result = idleKind
        ? await Promise.race([
            run.wait(),
            new Promise<{ status: 'cancelled' }>((resolve) => {
              setTimeout(() => resolve({ status: 'cancelled' }), 5_000);
            }),
          ])
        : await run.wait();
      if (idleKind && idleKind !== 'after_reply') {
        return 2;
      }
      if (result.status === 'error') {
        const detail = formatUnknownDetail(result.error);
        if (isAgentBusyError(detail)) {
          throw Object.assign(new Error(detail || 'agent still running'), { name: 'AgentBusyError' });
        }
        if (await models.switchOnRefusal(detail)) return runTurn(agent, prompt, recoveryLeft);
        if (recoveryLeft > 0 && shouldReturnRunErrorToAgent(detail)) {
          const brief = detail.replace(/\s+/g, ' ').trim().slice(0, 240);
          emit({
            type: 'stderr',
            data: `Cursor tool error — handing it back to the agent (${brief})`,
          });
          return runTurn(agent, cursorRunErrorRecoveryPrompt(detail), 0);
        }
        emit({
          type: 'stderr',
          data: detail
            ? `Cursor run failed (${result.id}): ${detail}`
            : `Cursor run failed (${result.id})`,
        });
        return 2;
      }
      // User stop / abort — not a failure for lastError.
      // The reply was in when the stream went idle, so the idle-cancel is a
      // finished turn, the same as a user stop.
      if (result.status === 'cancelled') return 0;

      // Billed USD is not on the stream — pull getUsage when the account supports it.
      try {
        const costUsd = await fetchCursorTurnCostUsd(
          (opts) => agent.getUsage(opts) as Promise<CursorAgentUsageSnapshot>,
          usageBefore,
          { runId: lastUsageRunId },
        );
        if (costUsd != null) {
          emit(cursorCostOnlyUsageEvent(costUsd));
        }
      } catch {
        /* best-effort */
      }
      return 0;
    } finally {
      stream.flush();
      liveRun = null;
    }
  }

  try {
    const opened = await openAgent();
    let agent = opened.agent;
    const prompt = opened.fresh ? promptForNewSession() : req.prompt;
    try {
      try {
        return await runTurn(agent, prompt);
      } catch (err) {
        // Steer killed the previous process, but Cursor still has that run.
        // Cancel it and send this prompt again instead of failing the turn.
        if (isAgentBusyError(err)) {
          await retryAfterBusy(agent);
          return await runTurn(agent, prompt);
        }
        // send() can throw the same unresumable errors after a "successful" resume.
        // Dispose first so that flush cannot overwrite the repaired catalog.
        if (!isUnresumableCursorSession(err)) throw err;
        const agentId = agent.agentId;
        await agent[Symbol.asyncDispose]().catch(() => undefined);
        const repaired = repairCursorCatalogForResume(storeRoot, note);
        if (repaired) {
          try {
            agent = await resumeAgent(agentId);
            return await runTurn(agent);
          } catch (err2) {
            if (!isUnresumableCursorSession(err2)) throw err2;
          }
        }
        emit({
          type: 'stderr',
          data: cursorSessionRecoveryMessage(err, agentId),
        });
        agent = await createAgent();
        return await runTurn(agent, promptForNewSession());
      }
    } finally {
      await agent[Symbol.asyncDispose]().catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof CursorAgentError) {
      emit({
        type: 'stderr',
        data: `Cursor startup failed: ${err.message}${err.isRetryable ? ' (retryable)' : ''}`,
      });
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    emit({ type: 'stderr', data: message });
    return 1;
  } finally {
    await closeCursorCatalogTurn();
  }
}

main().then(
  (code) => exitWhenFlushed(code),
  (err) => {
    emit({ type: 'stderr', data: err instanceof Error ? err.message : String(err) });
    exitWhenFlushed(1);
  },
);
