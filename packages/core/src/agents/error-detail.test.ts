import { describe, expect, it } from 'vitest';
import {
  extractJsonErrorMessage,
  fallbackTurnFailDetail,
  formatUnknownDetail,
  formatTurnExitError,
  humanizeAgentFailDetail,
  looksLikeAgentFailureMessage,
  clipToolResultForStore,
  looksLikeCursorSdkSourceDump,
  looksLikeHugeToolResultDump,
  looksLikeInvalidAgentSession,
  looksLikeBrightsyEmptyCompletion,
  looksLikeCursorStreamCutOff,
  looksLikeRetryableRunnerCrash,
  looksLikeV8Oom,
  looksLikeCodexMcpError,
  shouldRetryCodexPluginIsolate,
  shouldRetryFailedAgentTurn,
  shouldFeedErrorBackToAgent,
  formatAgentErrorContinuePrompt,
  pushTurnStderr,
  summarizeTurnStderr,
  turnFailChatText,
} from './error-detail.js';
import { classifyTurnFailure } from './turn-failure-class.js';
import { isNodeStderrNoise } from './node-stderr-noise.js';

describe('formatUnknownDetail', () => {
  it('reads RunError-shaped objects instead of [object Object]', () => {
    expect(formatUnknownDetail({ message: 'Model unavailable', code: 'model_not_found' })).toBe(
      'Model unavailable (model_not_found)',
    );
  });

  it('handles Error instances with optional code', () => {
    const err = Object.assign(new Error('boom'), { code: 'ECONNRESET' });
    expect(formatUnknownDetail(err)).toBe('boom (ECONNRESET)');
  });

  it('never returns [object Object]', () => {
    expect(formatUnknownDetail({})).not.toBe('[object Object]');
    expect(formatUnknownDetail({ nested: true })).toContain('nested');
  });
});

describe('extractJsonErrorMessage', () => {
  it('prefers message / nested error.message', () => {
    expect(extractJsonErrorMessage({ message: 'boom' })).toBe('boom');
    expect(extractJsonErrorMessage({ error: { message: 'nested' } })).toBe('nested');
    expect(
      extractJsonErrorMessage({ error: { data: { message: 'from data' } } }),
    ).toBe('from data');
    expect(extractJsonErrorMessage({ errors: [{ message: 'a' }, 'b'] })).toBe('a; b');
  });
});

describe('pushTurnStderr / summarizeTurnStderr', () => {
  it('skips Node.js version footers so lastError is useful', () => {
    const tail: string[] = [];
    pushTurnStderr(tail, 'Error: Cannot find module "@cursor/sdk"');
    pushTurnStderr(tail, '    at Module._resolveFilename (node:internal/modules/cjs/loader:1248:15)');
    pushTurnStderr(tail, 'Node.js v23.6.0');
    expect(summarizeTurnStderr(tail)).toContain('Cannot find module');
    expect(summarizeTurnStderr(tail)).not.toMatch(/Node\.js v23/);
  });

  it('never keeps Node warnings, so they cannot become lastError', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      "(node:5723) [CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call.",
    );
    pushTurnStderr(tail, '(Use `node --trace-warnings ...` to show where the warning was created)');
    pushTurnStderr(tail, '(node:12) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.');
    pushTurnStderr(tail, '(node:12) ExperimentalWarning: Fetch is an experimental feature.');
    pushTurnStderr(tail, '(Use `node --trace-deprecation ...` to show where the warning was created)');
    expect(tail).toEqual([]);
    expect(summarizeTurnStderr(tail)).toBe('');
    pushTurnStderr(tail, 'Error: spawn claude ENOENT');
    expect(summarizeTurnStderr(tail)).toBe('Error: spawn claude ENOENT');
    expect(isNodeStderrNoise('Warning: the agent printed this itself')).toBe(false);
  });

  it('prefers Cannot find package over ESM loader stack frames', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'execa' imported from /Apps/Sideboard.app/Contents/Resources/cursor-runtime/core-dist/chunk-LGXBYZZA.js",
    );
    pushTurnStderr(tail, 'at #cachedDefaultResolve (node:internal/modules/esm/loader:640:25)');
    pushTurnStderr(tail, 'at ModuleLoader.resolve (node:internal/modules/esm/loader:623:38)');
    pushTurnStderr(tail, "code: 'ERR_MODULE_NOT_FOUND'");
    expect(summarizeTurnStderr(tail)).toMatch(/Cannot find package 'execa'/);
    expect(summarizeTurnStderr(tail)).not.toMatch(/cachedDefaultResolve/);
  });

  it('keeps Cannot find package when the ESM stack fills the stderr tail', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'execa' imported from /Apps/Sideboard.app/Contents/Resources/cursor-runtime/core-dist/chunk-LGXBYZZA.js",
    );
    for (let i = 0; i < 20; i++) {
      pushTurnStderr(tail, `at ModuleLoader.resolve (node:internal/modules/esm/loader:${i}:38)`);
    }
    expect(summarizeTurnStderr(tail)).toMatch(/Cannot find package 'execa'/);
  });

  it('prefers Cannot find module over trailing stack frames', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      "Error: Cannot find module '/Apps/Sideboard.app/Contents/Resources/app.asar/…/cursor-runner.js'",
    );
    pushTurnStderr(tail, 'at wrapModuleLoad (node:internal/modules/cjs/loader:234:24)');
    pushTurnStderr(tail, 'at Function.executeUserEntryPoint [as runMain]');
    pushTurnStderr(tail, "code: 'MODULE_NOT_FOUND'");
    pushTurnStderr(tail, 'requireStack: []');
    expect(summarizeTurnStderr(tail)).toMatch(/Cannot find module.*cursor-runner/);
    expect(summarizeTurnStderr(tail)).not.toMatch(/wrapModuleLoad/);
  });

  it('keeps recent context from multiple stderr lines', () => {
    const tail: string[] = [];
    pushTurnStderr(tail, 'cursor-runner: empty stdin');
    pushTurnStderr(tail, 'Cursor startup failed: invalid API key');
    expect(summarizeTurnStderr(tail)).toContain('invalid API key');
  });
});

describe('humanizeAgentFailDetail / formatTurnExitError', () => {
  it('adds a credits hint without dropping the original message', () => {
    expect(humanizeAgentFailDetail('Credit balance is too low')).toMatch(/add credits/i);
    expect(humanizeAgentFailDetail('Credit balance is too low')).toContain(
      'Credit balance is too low',
    );
  });

  it('hints auth / API key failures', () => {
    expect(humanizeAgentFailDetail('Invalid User API Key')).toMatch(/Settings/i);
  });

  it('hints rate limits and model issues', () => {
    expect(humanizeAgentFailDetail('429 Too Many Requests')).toMatch(/retry/i);
    expect(humanizeAgentFailDetail('model gpt-x not found')).toMatch(/pick another model/i);
  });

  it('hints retryable Cursor startup network errors', () => {
    expect(
      humanizeAgentFailDetail('Cursor startup failed: Network request failed (retryable)'),
    ).toMatch(/retry the turn/i);
    expect(
      humanizeAgentFailDetail(
        'Cursor run failed (run-80eeb45d-de78-48f0-9c1a-7b2c3d4e5f60): [unknown] [internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR',
      ),
    ).toMatch(/fresh Cursor session/i);
    expect(
      humanizeAgentFailDetail('I did not receive a valid model response. Please try again.'),
    ).toMatch(/empty model completion/i);
  });

  it('detects invalid resume / missing session failures', () => {
    expect(looksLikeInvalidAgentSession('Session not found')).toBe(true);
    expect(looksLikeInvalidAgentSession('No conversation found with session ID: abc')).toBe(
      true,
    );
    expect(looksLikeInvalidAgentSession('failed to load session')).toBe(true);
    expect(
      looksLikeInvalidAgentSession(
        'Error: thread/resume: thread/resume failed: no rollout found for thread id 11111111-2222-3333-4444-555555555555 (code -32600)',
      ),
    ).toBe(true);
    expect(
      looksLikeInvalidAgentSession(
        'Cursor startup failed: Corrupt local agent checkpoint: missing root blob abc for agent agent-1',
      ),
    ).toBe(true);
    expect(
      looksLikeInvalidAgentSession('Agent agent-1ff554d1-14d1-42ff-9034-b9d2fe69e5f2 not found'),
    ).toBe(true);
    expect(
      looksLikeInvalidAgentSession(
        'Cursor startup failed: Run run-fafc1435-48a8-41ad-b506-d649a5fb34a9 not found for agent agent-cd0cd0da-30de-4d5a-8e0a-3b984e889994',
      ),
    ).toBe(true);
    expect(looksLikeInvalidAgentSession('Credit balance is too low')).toBe(false);
    expect(looksLikeInvalidAgentSession('model gpt-x not found')).toBe(false);
  });

  it('retries native Node/Cursor runner crashes once', () => {
    expect(
      looksLikeRetryableRunnerCrash(
        '30: 0x107aca130 uv_run [/opt/homebrew/Cellar/libuv/1.49.2/lib/libuv.1.dylib]',
      ),
    ).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor runner crashed in Node (Homebrew Node + shared libuv). Install Node 24 LTS (`brew install node@24`) and retry.',
      ),
    ).toBe(true);
    expect(looksLikeRetryableRunnerCrash('')).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor run failed (run-efad13a4-5c61-401c-8e76-6559fd0908cc): Connection stalled',
      ),
    ).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor run failed (run-80eeb45d-de78-48f0-9c1a-7b2c3d4e5f60): [unknown] [internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR',
      ),
    ).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'I did not receive a valid model response. Please try again.',
      ),
    ).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash('Cursor startup failed: Network request failed (retryable)'),
    ).toBe(true);
    expect(looksLikeRetryableRunnerCrash('Network request failed')).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor run failed (run-d15367a4-534f-4129-b3c6-4e8342257944): [unknown] Premature close',
      ),
    ).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor run failed (run-909cc631-8dae-4e59-ab13-3ab8a13945c4): [unavailable] Error',
      ),
    ).toBe(true);
    expect(looksLikeCursorStreamCutOff('[unknown] Premature close')).toBe(true);
    expect(looksLikeCursorStreamCutOff('[unavailable] Error')).toBe(true);
    expect(
      looksLikeRetryableRunnerCrash(
        'Cursor run failed: Cursor stopped responding after a tool call (Grok 4.7)',
      ),
    ).toBe(true);
    expect(
      looksLikeCursorStreamCutOff(
        '[unknown] [canceled] http/2 stream closed with error code CANCEL (0x8)',
      ),
    ).toBe(true);
    expect(looksLikeCursorStreamCutOff('user canceled the turn')).toBe(false);
    expect(looksLikeCursorStreamCutOff('Model unavailable')).toBe(false);
    expect(looksLikeCursorStreamCutOff('[feature_unavailable] This feature is not available')).toBe(
      false,
    );
    expect(
      shouldRetryFailedAgentTurn('Cursor startup failed: Network request failed (retryable)', {
        hasSession: false,
      }),
    ).toBe(true);
    expect(looksLikeRetryableRunnerCrash('Credit balance is too low')).toBe(false);
    expect(looksLikeRetryableRunnerCrash("Cannot find package 'execa'")).toBe(false);
    expect(
      looksLikeRetryableRunnerCrash('Cursor startup failed: invalid API key'),
    ).toBe(false);
    // CLI agents retry inside the vendor process — do not treat their API
    // errors as a dead runner (that would stack a second full spawn).
    expect(looksLikeRetryableRunnerCrash('API Error: 500 Internal server error')).toBe(
      false,
    );
    expect(
      looksLikeCursorStreamCutOff('Stream closed with error code NGHTTP2_INTERNAL_ERROR'),
    ).toBe(true);
    expect(looksLikeCursorStreamCutOff('Stream closed with error code')).toBe(false);
    expect(looksLikeRetryableRunnerCrash('Stream closed with error code')).toBe(false);
    expect(looksLikeRetryableRunnerCrash('API Error: Connection error')).toBe(false);
    expect(
      looksLikeBrightsyEmptyCompletion('I did not receive a valid model response. Please try again.'),
    ).toBe(true);
    expect(
      looksLikeBrightsyEmptyCompletion(
        'Error: I did not receive a valid model response. Please try again.',
      ),
    ).toBe(true);
    expect(
      looksLikeBrightsyEmptyCompletion(
        'The CLI printed I did not receive a valid model response after tools finished.',
      ),
    ).toBe(false);
    expect(
      looksLikeRetryableRunnerCrash(
        'The CLI printed I did not receive a valid model response after tools finished.',
      ),
    ).toBe(false);
    expect(looksLikeRetryableRunnerCrash('API retry 5/5 (wait 800ms)')).toBe(false);
    expect(
      shouldRetryFailedAgentTurn('Codex turn failed', { hasSession: false }),
    ).toBe(false);
    expect(
      shouldRetryFailedAgentTurn('Session not found', { hasSession: true }),
    ).toBe(true);
    expect(
      shouldRetryFailedAgentTurn('Session not found', { hasSession: false }),
    ).toBe(false);
  });

  it('surfaces opaque exits with a generic hint', () => {
    expect(formatTurnExitError(1, '')).toMatch(/without details/i);
  });

  it('keeps arbitrary CLI errors intact', () => {
    expect(formatTurnExitError(1, 'API Error: 500 Internal server error')).toBe(
      'exit 1: API Error: 500 Internal server error',
    );
  });

  it('skips Reconnecting noise in the stderr tail', () => {
    const tail: string[] = [];
    pushTurnStderr(tail, 'Reconnecting...');
    pushTurnStderr(tail, 'Invalid User API Key');
    expect(summarizeTurnStderr(tail)).toBe('Invalid User API Key');
  });

  it('prefers Cursor startup failed over trailing minified dumps', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      'Cursor startup failed: Corrupt local agent checkpoint: missing root blob abc for agent agent-1',
    );
    pushTurnStderr(
      tail,
      `ce.now();yield Promise.all([(0,D.ly)(r.apiKey)]);const C="rg",M=process.env.CURSOR_RIPGREP_PATH;${'x'.repeat(200)}`,
    );
    expect(summarizeTurnStderr(tail)).toMatch(/Corrupt local agent checkpoint/);
    expect(summarizeTurnStderr(tail)).not.toMatch(/CURSOR_RIPGREP_PATH/);
  });

  it('prefers Cursor run failed over in-process checkpoint recovery notes', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      'Cursor agent agent-1 is unresumable (Corrupt local agent checkpoint: missing root blob abc for agent agent-1) — starting a new session',
    );
    pushTurnStderr(tail, 'Connection stalled');
    pushTurnStderr(
      tail,
      'Cursor run failed (run-efad13a4-5c61-401c-8e76-6559fd0908cc): Connection stalled',
    );
    const summary = summarizeTurnStderr(tail);
    expect(summary).toMatch(/Cursor run failed.*Connection stalled/i);
    expect(summary).not.toMatch(/unresumable|missing root blob/i);
    expect(formatTurnExitError(2, summary)).toMatch(/retry the turn/i);
  });

  it('summarizes nested Electron crash stacks instead of dyld frames', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      '32: 0x10985baac v8::ValueSerializer::Delegate::HasCustomHostObject(v8::Isolate*) [/Applications/Sideboard.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework]',
    );
    pushTurnStderr(
      tail,
      '33: 0x1098574f4 ElectronInitializeICUandStartNode [/Applications/Sideboard.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework]',
    );
    expect(summarizeTurnStderr(tail)).toMatch(/nested Chromium/i);
  });

  it('summarizes Homebrew Node + shared libuv stacks instead of hex frames', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      '30: 0x107aca130 uv_run [/opt/homebrew/Cellar/libuv/1.49.2/lib/libuv.1.dylib]',
    );
    pushTurnStderr(
      tail,
      '31: 0x10436a48c node::SpinEventLoopInternal(node::Environment*) [/opt/homebrew/Cellar/node/23.6.0/bin/node]',
    );
    const summary = summarizeTurnStderr(tail);
    expect(summary).toMatch(/Homebrew Node \+ shared libuv/i);
    expect(summary).toMatch(/brew install node@24/);
    expect(summary).not.toMatch(/0x107aca130/);
    expect(formatTurnExitError(1, summary)).toMatch(/brew install node@24/);
  });

  it('does not tell users to brew-install Node when bundled official Node aborted', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      '31: 0x10100c130 uv__io_poll [/Applications/Sideboard.app/Contents/Resources/node/bin/node]',
    );
    pushTurnStderr(
      tail,
      '32: 0x100ff8300 uv_run [/Applications/Sideboard.app/Contents/Resources/node/bin/node]',
    );
    pushTurnStderr(
      tail,
      '33: 0x10030f394 node::SpinEventLoopInternal(node::Environment*) [/Applications/Sideboard.app/Contents/Resources/node/bin/node]',
    );
    const summary = summarizeTurnStderr(tail);
    expect(summary).toMatch(/Cursor runner crashed in Node/i);
    expect(summary).not.toMatch(/Homebrew|brew install|0x10100c130/i);
    expect(formatTurnExitError(1, summary)).not.toMatch(/brew install/);
    expect(
      humanizeAgentFailDetail(
        '31: 0x10100c130 uv__io_poll [/Applications/Sideboard.app/Contents/Resources/node/bin/node]\n32: 0x100ff8300 uv_run [/Applications/Sideboard.app/Contents/Resources/node/bin/node]',
      ),
    ).not.toMatch(/brew install/);
  });

  it('keeps V8 OOM over trailing native frames and retries it only with a session', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    );
    for (let i = 0; i < 20; i++) {
      pushTurnStderr(
        tail,
        `${i}: 0x10100c130 uv__io_poll [/Applications/Sideboard.app/Contents/Resources/node/bin/node]`,
      );
    }
    const summary = summarizeTurnStderr(tail);
    expect(summary).toMatch(/ran out of memory/i);
    expect(summary).not.toMatch(/brew install|0x10100c130/i);
    expect(looksLikeV8Oom(summary)).toBe(true);
    expect(looksLikeRetryableRunnerCrash(summary)).toBe(false);
    expect(shouldRetryFailedAgentTurn(summary, { hasSession: false })).toBe(false);
    expect(shouldRetryFailedAgentTurn(summary, { hasSession: true })).toBe(true);
    expect(formatTurnExitError(1, summary)).toMatch(/ran out of memory/i);
  });

  it('does not surface a minified Cursor local-agent dump as lastError', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      `ce.now();yield Promise.all([(0,D.ly)(r.apiKey),(0,D.mU)(r.apiKey)]),u=performance.now()-e}const k=r.workingDirectory||process.cwd();const C="rg",M=process.env.CURSOR_RIPGREP_PATH;${'x'.repeat(80)}`,
    );
    expect(summarizeTurnStderr(tail)).toMatch(/truncated crash dump/i);
  });

  it('replaces a cursor-runtime SDK source dump (huge tool result) with a short hint', () => {
    const dump =
      'file:///Applications/Sideboard.app/Contents/Resources/cursor-runtime/node_modules/@cursor/sdk/dist/esm/index.js:1 importas e from"@bufbuild/protobuf";importas t from"@connectrpc/connect";importas n from"assert";importas r from"buffer";importas s from"crypto";importas o from"events";importas i from"fs";importas a from"node:assert";importas l from"node:async_hooks";importas u from"node:buffer";importas m from"node:child_process";importas c from"node:constants";import*as d from"node:cry';
    expect(looksLikeCursorSdkSourceDump(dump)).toBe(true);
    expect(clipToolResultForStore(dump)).toMatch(/huge tool result/i);
    const tail: string[] = [];
    pushTurnStderr(tail, dump);
    expect(summarizeTurnStderr(tail)).toMatch(/huge tool result/i);
    expect(summarizeTurnStderr(tail)).not.toMatch(/importas e from/);
    expect(fallbackTurnFailDetail(dump)).toMatch(/huge tool result/i);
    expect(
      turnFailChatText({ exitCode: 1, assistantText: dump, detail: '' }),
    ).toMatch(/huge tool result/i);
    expect(
      turnFailChatText({ exitCode: 1, assistantText: dump, detail: '' }),
    ).not.toMatch(/importas e from|bufbuild/);
    expect(
      turnFailChatText({ exitCode: 0, assistantText: dump, detail: '' }),
    ).toBe(dump);
    expect(looksLikeRetryableRunnerCrash(dump)).toBe(true);
  });

  it('truncates ordinary large JSON instead of labeling it a crash', () => {
    const json = `[${Array.from({ length: 200 }, (_, i) => `{"timestamp":"${i}","message":"${'x'.repeat(80)}"}`).join(',')}]`;
    expect(looksLikeHugeToolResultDump(json)).toBe(false);
    expect(looksLikeCursorSdkSourceDump(json)).toBe(false);
    const clipped = clipToolResultForStore(json);
    expect(clipped).not.toMatch(/crashed mid-turn|huge tool result/i);
    expect(clipped).toMatch(/truncated \d+ chars — write output to \.context\/cli\//);
    expect(clipped?.startsWith(json.slice(0, 5_000))).toBe(true);
    expect(clipped?.endsWith(json.slice(-2_000))).toBe(true);
    expect(fallbackTurnFailDetail(json)).toBe('');
    expect(
      turnFailChatText({ exitCode: 0, assistantText: json, detail: '' }),
    ).toBe(json);
    expect(
      turnFailChatText({ exitCode: 1, assistantText: json, detail: '' }),
    ).not.toMatch(/crashed mid-turn|huge tool result/i);
    expect(
      turnFailChatText({ exitCode: 1, assistantText: json, detail: '' }),
    ).toContain(json);
  });

  it('keeps a small tool result intact', () => {
    expect(clipToolResultForStore('{"ok":true}')).toBe('{"ok":true}');
  });

  it('clips a huge wait_for_job result without breaking JSON', () => {
    const payload = {
      stillRunning: true,
      ok: false,
      failed: false,
      status: 'running',
      id: 'gha-release',
      phase: 'Build',
      delta: `${'Refreshing run status every 3 seconds.\n✓ step\n'.repeat(400)}last frame`,
      progress: 'x'.repeat(2_000),
      hint: 'Job is still running. '.repeat(20),
    };
    const raw = JSON.stringify(payload);
    expect(raw.length).toBeGreaterThan(8_000);
    const clipped = clipToolResultForStore(raw);
    expect(clipped).toBeTruthy();
    const parsed = JSON.parse(clipped!);
    expect(parsed.id).toBe('gha-release');
    expect(parsed.stillRunning).toBe(true);
    expect(typeof parsed.delta).toBe('string');
    expect(parsed.delta).toMatch(/last frame/);
    expect(clipped!.length).toBeLessThanOrEqual(8_000);
  });

  it('does not treat wait_for_turn JSON as a job wait stub', () => {
    const payload = {
      stillRunning: false,
      status: 'idle',
      id: 'thread-child',
      text: `Recommendation\n\n${'x'.repeat(9_000)}`,
      progress: 'Child finished.',
      hint: 'Turn completed.',
    };
    const raw = JSON.stringify(payload);
    expect(raw.length).toBeGreaterThan(8_000);
    const clipped = clipToolResultForStore(raw);
    expect(clipped).toBeTruthy();
    expect(clipped).toContain('Recommendation');
    expect(clipped).not.toMatch(/"delta":""/);
    const parsed = (() => {
      try {
        return JSON.parse(clipped!);
      } catch {
        return null;
      }
    })();
    if (parsed) {
      expect(parsed.text).toBeTruthy();
      expect(parsed.delta).toBeUndefined();
    }
  });

  it('summarizes Cursor findFilesWithRipgrep / resource_exhausted instead of asar stacks', () => {
    const tail: string[] = [];
    pushTurnStderr(
      tail,
      'at file:///Applications/Sideboard.app/Contents/Resources/app.asar/node_modules/@cursor/sdk/dist/esm/357.js:1:487342 at AsyncGenerator.next (<anonymous>) at async Ie.findFilesWithRipgrep (file:///Applications/Sideboard.app/Contents/Resources/app.asar/node_modules/@cursor/sdk/dist/esm/357.js:1:494988) [resource_exhausted] Error Cursor run failed (run-80eeb45d-de78-48',
    );
    const summary = summarizeTurnStderr(tail);
    expect(summary).toMatch(/ripgrep \/ resource_exhausted/i);
    expect(summary).not.toMatch(/app\.asar/);
    expect(formatTurnExitError(2, summary)).toMatch(/ripgrep \/ resource_exhausted/i);
    expect(formatTurnExitError(2, summary)).not.toMatch(/^exit 2:/);
  });

  it('recovers session-limit text when stderr is empty', () => {
    const msg =
      "You've hit your session limit · resets 7:10pm (America/Los_Angeles)";
    expect(looksLikeAgentFailureMessage(msg)).toBe(true);
    expect(fallbackTurnFailDetail(msg)).toBe(msg);
    // User-facing limit copy — no "exit 1:" prefix.
    expect(formatTurnExitError(1, fallbackTurnFailDetail(msg))).toBe(msg);
  });

  it('treats a bare exit code on stderr as empty detail', () => {
    expect(formatTurnExitError(1, 'exit 1')).toMatch(/without details/i);
  });

  it('puts runner crashes into chat text when the agent said nothing', () => {
    const detail =
      'Cursor runner crashed in Node (Homebrew Node + shared libuv). Install Node 24 LTS (`brew install node@24`) and retry.';
    expect(turnFailChatText({ exitCode: 1, assistantText: '', detail })).toBe(detail);
    expect(
      turnFailChatText({
        exitCode: 1,
        assistantText: 'already wrote a review',
        detail,
      }),
    ).toContain('already wrote a review');
    expect(
      turnFailChatText({
        exitCode: 1,
        assistantText: 'already wrote a review',
        detail,
      }),
    ).toContain('Cursor runner crashed');
    expect(turnFailChatText({ exitCode: 0, assistantText: '', detail })).toBe('');
  });

  it('feeds runner crashes back to the agent, but not auth/quota', () => {
    expect(
      shouldFeedErrorBackToAgent({
        detail:
          'Cursor runner crashed in Node (Homebrew Node + shared libuv). Install Node 24 LTS (`brew install node@24`) and retry.',
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail: "You've hit your session limit · resets 7:10pm",
      }),
    ).toBe(false);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'exit 1: agent exited without details',
        assistantText: '',
        partsCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'some tool warning',
        assistantText: 'I finished the edit',
        partsCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldFeedErrorBackToAgent({
        detail:
          'Cursor run failed (run-80eeb45d-de78-48f0-9c1a-7b2c3d4e5f60): [unknown] [internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR',
        assistantText: 'Tests passed. Next I will commit.',
        partsCount: 4,
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail:
          'Cursor run failed (run-d407d8d0-5998-42fb-87c7-aa95e02a0bfe): [unknown] Premature close',
        assistantText: 'The live update path is missing.',
        partsCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'Cursor run failed (run-909cc631-8dae-4e59-ab13-3ab8a13945c4): [unavailable] Error',
        assistantText: 'I will fix those types before committing.',
        partsCount: 3,
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail:
          'Cursor run failed (run-e4fe7b4d-45e0-40c0-a377-c30428439dfc): [unknown] [canceled] http/2 stream closed with error code CANCEL (0x8)',
        assistantText: 'The nits are the tool copy. I will trace those paths.',
        partsCount: 34,
      }),
    ).toBe(true);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'Cursor run failed: Cursor stopped responding after a tool call (Grok 4.7)',
        assistantText: "I'll review this branch against main.",
        partsCount: 3,
      }),
    ).toBe(true);
    expect(
      humanizeAgentFailDetail('Cursor stopped responding after a tool call (Grok 4.7)'),
    ).toMatch(/retry the turn/i);
    expect(humanizeAgentFailDetail('[unknown] Premature close')).toMatch(/retry the turn/i);
    expect(formatAgentErrorContinuePrompt('segfault at 0x0')).toMatch(/Continue from where you left off/);
  });

  it('feeds Codex PostHog / MCP AuthRequired back even after tools already ran', () => {
    expect(
      looksLikeCodexMcpError(
        'MCP error: AuthRequired from posthog (rmcp transport worker quit)',
      ),
    ).toBe(true);
    expect(looksLikeCodexMcpError('Invalid User API Key')).toBe(false);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'turn failed: AuthRequired connecting to PostHog MCP',
        assistantText: 'I was about to query feature flags.',
        partsCount: 3,
      }),
    ).toBe(true);
    expect(
      humanizeAgentFailDetail('PostHog MCP OAuth AuthRequired'),
    ).toMatch(/MCP servers/);
    expect(
      shouldRetryCodexPluginIsolate(
        'Error loading config.toml: invalid transport in mcp_servers.posthog',
      ),
    ).toBe(true);
    expect(
      shouldRetryCodexPluginIsolate('AuthRequired from posthog', {
        alreadyIsolated: true,
      }),
    ).toBe(false);
    expect(looksLikeCodexMcpError('MCP server error: unauthorized')).toBe(false);
    expect(
      shouldFeedErrorBackToAgent({
        detail: 'MCP server error: unauthorized',
        assistantText: 'Checking Linear',
        partsCount: 2,
      }),
    ).toBe(false);
  });

  it('keeps exit code for opaque CLI failures', () => {
    expect(formatTurnExitError(2, 'segfault at 0x0')).toBe('exit 2: segfault at 0x0');
  });
});

describe('classifyTurnFailure', () => {
  it('puts quota ahead of auth and names a refusal', () => {
    expect(classifyTurnFailure('')).toBeNull();
    expect(classifyTurnFailure("You've hit your session limit")).toBe('quota');
    expect(classifyTurnFailure('credit balance is too low')).toBe('quota');
    expect(classifyTurnFailure('429 too many requests')).toBe('quota');
    expect(classifyTurnFailure('Invalid API key')).toBe('auth');
    expect(classifyTurnFailure('prompt is too long')).toBe('refused');
    expect(classifyTurnFailure('the model refused the request')).toBe('refused');
    expect(classifyTurnFailure('connection stalled')).toBe('timeout');
    expect(classifyTurnFailure('cursor runner crashed in node')).toBe('runner');
    expect(classifyTurnFailure('something else went wrong')).toBe('other');
    expect(classifyTurnFailure('billing page tests failed')).toBe('other');
    expect(classifyTurnFailure('the API returned unauthorized')).toBe('other');
    expect(classifyTurnFailure('authentication failed for the webhook')).toBe('other');
    expect(classifyTurnFailure('the script set a timeout')).toBe('other');
    expect(classifyTurnFailure('inactivity in the worker pool')).toBe('other');
  });
});

describe('clipping a held job wait', () => {
  const held = (delta: string) =>
    JSON.parse(
      clipToolResultForStore(
        JSON.stringify({ stillRunning: true, status: 'running', id: 'pack', delta, progress: delta, fromLine: 3, toLine: 9 }),
      )!,
    ) as { fromLine?: number; toLine?: number; delta: string };

  it('keeps every line of colored output by dropping the color codes, not the lines', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `ok ${i + 1}`);
    const color = (line: string) => `${'\u001b[1m'.repeat(8)}${line}\u001b[0m`;
    expect(held(lines.map(color).join('\n')).delta).toBe(lines.join('\n'));
  });

  it('keeps the line range when escaping pushes the result over the limit', () => {
    const delta = '"\\'.repeat(2_000);
    const stored = held(delta);
    expect(stored.delta.length).toBeLessThan(delta.length);
    expect([stored.fromLine, stored.toLine]).toEqual([3, 9]);
  });
});
