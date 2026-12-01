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
  createCursorStreamToolProgress,
  formatCursorStreamIdleAfterToolsError,
  isCursorIdleAfterCompletedTool,
  noteCursorAgentEvent,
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
import { buildCursorModelSelection, type CursorModelSelection } from './cursor-model-selection.js';
import {
  cursorFallbackModelId,
  cursorModelSwapNotice,
  cursorModelsFromUnavailableError,
  fitCursorModelToCatalog,
  isCursorModelUnavailableError,
  type CursorCatalogModel,
} from './cursor-model-fallback.js';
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
  // Grok Build (formerly Cursor) tiers differ in models and params. Fit the
  // chat's pick to this account's catalog so a lower plan runs instead of
  // failing every turn on Auto / a third-party model / a param it lacks.
  let catalog = await loadCursorCatalog(sdk, apiKey);
  const fitted = fitCursorModelToCatalog(
    buildCursorModelSelection(req.model, { effort: req.effort, fast: Boolean(req.fast) }),
    catalog,
  );
  let model: CursorModelSelection = fitted.selection;
  let modelFallbackUsed = false;
  const mode = req.planMode ? ('plan' as const) : ('agent' as const);
  const storeRoot = cursorSdkStoreDir(req.threadId);
  const note = (line: string) => emit({ type: 'stderr', data: line });
  if (fitted.notice) note(fitted.notice);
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
    model,
    mode,
    local,
    name: 'Sideboard' as const,
    disallowedTools: cursorDisallowedTools(req.planMode),
    ...(mcpServers ? { mcpServers } : {}),
  });

  /**
   * The model (or a param) was refused for this plan. Switch once to a model
   * the account lists, and say so in the transcript. False when this is not a
   * model refusal, the switch was already used, or nothing else is available.
   */
  async function switchToFallbackModel(err: unknown): Promise<boolean> {
    if (modelFallbackUsed) return false;
    const detail = formatUnknownDetail(err);
    if (!isCursorModelUnavailableError(detail)) return false;
    modelFallbackUsed = true;
    if (!catalog || catalog.length === 0) {
      catalog = await loadCursorCatalog(sdk!, apiKey);
    }
    const known = catalog && catalog.length > 0 ? catalog : cursorModelsFromUnavailableError(detail);
    // Same model but a refused param: retry it bare before giving it up.
    const nextId =
      model.params && model.params.length > 0 && known.some((m) => m.id === model.id)
        ? model.id
        : cursorFallbackModelId(known, { exclude: model.id });
    if (!nextId) return false;
    note(
      nextId === model.id
        ? `Grok Build refused the settings for ${model.id} on this plan — retrying with the model's defaults.`
        : cursorModelSwapNotice(model.id, nextId, known),
    );
    model = { id: nextId };
    return true;
  }

  async function withModelFallback<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!(await switchToFallbackModel(err))) throw err;
      return fn();
    }
  }

  const retryTransport = <T>(fn: () => Promise<T>): Promise<T> =>
    retryOnceOnRetryableCursorError(fn, (err) => {
      emit({ type: 'stderr', data: cursorRetryableTransportMessage(err) });
    });

  async function createAgent() {
    return withModelFallback(() => retryTransport(() => Agent.create(createOpts())));
  }

  function resumeAgent(agentId: string) {
    return withModelFallback(() => {
      const { name: _name, ...opts } = createOpts();
      return retryTransport(() => Agent.resume(agentId, opts));
    });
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
    // Pass the model on every send so a resumed agent picks up a fallback.
    const sendOpts = () => ({
      ...cursorSendOptions(mcpServers, mode),
      model,
      ...extra,
    });
    return withModelFallback(async () => {
      try {
        return await retryTransport(() => agent.send(prompt, sendOpts()));
      } catch (err) {
        if (!isAgentBusyError(err)) throw err;
        await retryAfterBusy(agent);
        return retryTransport(() => agent.send(prompt, sendOpts()));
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
    let streamIdle = false;
    let streamIdleAfterTools = false;
    try {
      for await (const msg of iterateUntilIdle(
        run.stream(),
        CURSOR_STREAM_IDLE_MS,
        () => {
          streamIdle = true;
          streamIdleAfterTools = isCursorIdleAfterCompletedTool(toolProgress);
          emit({
            type: 'stderr',
            data: streamIdleAfterTools
              ? `Cursor run failed: ${formatCursorStreamIdleAfterToolsError(req.model)}`
              : 'Cursor stream idle — finishing the turn (SDK stream did not close)',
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

      const result = streamIdle
        ? await Promise.race([
            run.wait(),
            new Promise<{ status: 'cancelled' }>((resolve) => {
              setTimeout(() => resolve({ status: 'cancelled' }), 5_000);
            }),
          ])
        : await run.wait();
      if (streamIdleAfterTools) {
        return 2;
      }
      if (result.status === 'error') {
        const detail = formatUnknownDetail(result.error);
        if (isAgentBusyError(detail)) {
          throw Object.assign(new Error(detail || 'agent still running'), { name: 'AgentBusyError' });
        }
        if (await switchToFallbackModel(detail)) {
          return runTurn(agent, prompt, recoveryLeft);
        }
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
      if (result.status === 'cancelled') {
        // Idle-cancel already logged stderr. A user stop is also `cancelled`
        // but did not set streamIdle — that one is a clean exit.
        if (streamIdle) return 1;
        return 0;
      }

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

/** This account's model catalog, or null when it cannot be read in time. */
async function loadCursorCatalog(
  sdk: CursorSdk,
  apiKey: string | undefined,
): Promise<CursorCatalogModel[] | null> {
  if (!apiKey) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listed = await Promise.race([
      sdk.Cursor.models.list({ apiKey }) as Promise<CursorCatalogModel[]>,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CURSOR_CATALOG_TIMEOUT_MS);
      }),
    ]);
    return Array.isArray(listed) && listed.length > 0 ? listed : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CURSOR_CATALOG_TIMEOUT_MS = 8_000;

main().then(
  (code) => exitWhenFlushed(code),
  (err) => {
    emit({ type: 'stderr', data: err instanceof Error ? err.message : String(err) });
    exitWhenFlushed(1);
  },
);
