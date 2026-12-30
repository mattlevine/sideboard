import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clipToolResultForStore, TOOL_RESULT_STORE_MAX_CHARS } from './error-detail.js';
import {
  clipAgentEventForEmit,
  clipMcpToolResult,
  spillAndClipToolResult,
} from './tool-result-clip.js';

describe('spillAndClipToolResult', () => {
  it('leaves a small payload unchanged and does not write a spill file', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-clip-small-'));
    expect(spillAndClipToolResult('{"ok":true}', { cwd })).toBe('{"ok":true}');
  });

  it('clips oversized JSON and spills the original to .context/cli/', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-clip-spill-'));
    const json = `[${Array.from({ length: 200 }, (_, i) => `{"i":${i},"m":"${'x'.repeat(80)}"}`).join(',')}]`;
    expect(json.length).toBeGreaterThan(TOOL_RESULT_STORE_MAX_CHARS);
    const out = spillAndClipToolResult(json, { cwd, prefix: 'mcp' });
    expect(out.length).toBeLessThan(json.length);
    expect(out).toMatch(/truncated \d+ chars/);
    expect(out).toMatch(/\.context\/cli\/mcp-/);
    expect(out).not.toMatch(/crashed mid-turn/i);
    const match = out.match(/Full output: (\S+\.txt)/);
    expect(match?.[1]).toBeTruthy();
    expect(readFileSync(match![1]!, 'utf8')).toBe(json);
  });

  it('does not spill a Cursor SDK source dump', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-clip-dump-'));
    const dump =
      'file:///Applications/Sideboard.app/Contents/Resources/cursor-runtime/node_modules/@cursor/sdk/dist/esm/index.js:1 importas e from"@bufbuild/protobuf";' +
      'x'.repeat(500);
    const out = spillAndClipToolResult(dump, { cwd });
    expect(out).toMatch(/huge tool result/i);
    expect(out).not.toMatch(/Full output:/);
  });
});

describe('clipMcpToolResult', () => {
  it('clips text blocks and preserves isError', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-mcp-clip-'));
    const text = 'n'.repeat(TOOL_RESULT_STORE_MAX_CHARS + 50);
    const clipped = clipMcpToolResult(
      { content: [{ type: 'text', text }], isError: true },
      cwd,
    );
    expect(clipped.isError).toBe(true);
    const block = clipped.content?.[0];
    expect(block?.text?.length).toBeLessThan(text.length);
    expect(block?.text).toMatch(/\.context\/cli\//);
  });
});

describe('clipAgentEventForEmit', () => {
  it('clips tool_result content', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-emit-clip-'));
    const content = 'y'.repeat(TOOL_RESULT_STORE_MAX_CHARS + 20);
    const out = clipAgentEventForEmit(
      { type: 'tool_result', id: 't1', content },
      cwd,
    ) as { content: string };
    expect(out.content.length).toBeLessThan(content.length);
  });

  it('replaces an SDK dump on stderr without spilling', () => {
    const dump =
      'file:///Applications/Sideboard.app/Contents/Resources/cursor-runtime/node_modules/@cursor/sdk/dist/esm/index.js:1 importas e from"@bufbuild/protobuf";' +
      'z'.repeat(200);
    const out = clipAgentEventForEmit({ type: 'stderr', data: dump }) as {
      data: string;
    };
    expect(out.data).toMatch(/huge tool result/i);
  });

  it('does not clip ordinary assistant stdout', () => {
    const data = 'hello '.repeat(2_000);
    expect(clipAgentEventForEmit({ type: 'stdout', data })).toEqual({
      type: 'stdout',
      data,
    });
  });
});

describe('spill directory', () => {
  it('creates .context/cli when missing', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-cli-mkdir-'));
    mkdirSync(join(cwd, 'src'));
    const out = spillAndClipToolResult('k'.repeat(TOOL_RESULT_STORE_MAX_CHARS + 10), {
      cwd,
    });
    expect(out).toMatch(/\.context\/cli\//);
    writeFileSync(join(cwd, 'src', 'ok.txt'), 'ok');
  });
});

/** A held job wait's `earlier` lines are for the agent. The log pane reads the stored copy. */
describe('a job wait reply with `earlier`', () => {
  const block = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${prefix}${i} ${'x'.repeat(40)}`).join('\n');
  const base = { stillRunning: true, ok: false, failed: false, status: 'running', id: 'demo', pid: 7 };
  const small = { ...base, delta: 'c', progress: 'a\nb\nc\n' };
  /** Full-size blocks and a long progress tail: the store trims it, and `earlier` alone is over half. */
  const big = { ...base, delta: block('d', 80), progress: block('p', 30) };
  const reply = (rec: object) => JSON.stringify({ ...rec, earlier: block('e', 80) });

  it('is stored exactly as the reply without it', () => {
    for (const rec of [small, big]) {
      expect(clipToolResultForStore(reply(rec))).toBe(clipToolResultForStore(JSON.stringify(rec)));
    }
  });

  it('reaches a Cursor agent whole, untouched when nothing is trimmed', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-clip-earlier-'));
    expect(spillAndClipToolResult(reply(small), { cwd })).toBe(reply(small));
    const out = spillAndClipToolResult(reply(big), { cwd });
    const [json] = out.split('\n\nFull output: ');
    const sent = JSON.parse(json!) as { earlier: string; delta: string };
    const stored = JSON.parse(clipToolResultForStore(JSON.stringify(big))!) as { delta: string };
    expect(sent.earlier).toBe(block('e', 80));
    expect(sent.delta).toBe(stored.delta);
  });

  it('is left out of the Cursor transcript event, after the spill note too', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-clip-earlier-emit-'));
    for (const rec of [small, big]) {
      const content = spillAndClipToolResult(reply(rec), { cwd });
      const event = clipAgentEventForEmit({ type: 'tool_result', content }, cwd) as { content: string };
      const stored = clipToolResultForStore(event.content)!;
      expect(stored).not.toContain('"earlier"');
      const kept = clipToolResultForStore(JSON.stringify(rec))!;
      expect(stored.split('\n\nFull output: ')[0]).toBe(kept);
    }
  });

  it('is put back in print order, before `delta`', () => {
    const out = spillAndClipToolResult(reply(big), { cwd: mkdtempSync(join(tmpdir(), 'sb-clip-order-')) });
    const keys = Object.keys(JSON.parse(out.split('\n\nFull output: ')[0]!) as object);
    expect(keys.indexOf('earlier')).toBe(keys.indexOf('delta') - 1);
  });

  it('stays bounded in the agent’s result, whatever it holds', () => {
    const huge = 'e'.repeat(60_000);
    for (const rec of [small, big]) {
      const out = spillAndClipToolResult(JSON.stringify({ ...rec, earlier: huge }), {
        cwd: mkdtempSync(join(tmpdir(), 'sb-clip-bound-')),
      });
      expect(out.length).toBeLessThan(TOOL_RESULT_STORE_MAX_CHARS + 5_000);
      const sent = JSON.parse(out.split('\n\nFull output: ')[0]!) as { earlier: string };
      expect(sent.earlier).toContain('truncated 60000 chars');
    }
  });

  it('is only an exception on a job wait reply: other JSON keeps the field', () => {
    const others = [
      { started: true, earlier: 'kept' },
      { stopped: true, id: 'x', earlier: 'kept' },
      { delta: 'd', status: 'ok', earlier: 'kept' },
      { reason: 'already-running', earlier: 'kept' },
    ];
    for (const other of others) {
      const content = JSON.stringify(other);
      expect(clipToolResultForStore(content)).toBe(content);
      const event = clipAgentEventForEmit({ type: 'tool_result', content }) as { content: string };
      expect(event.content).toBe(content);
    }
    const huge = JSON.stringify({ started: true, earlier: 'e'.repeat(60_000) });
    expect(spillAndClipToolResult(huge).length).toBeLessThan(TOOL_RESULT_STORE_MAX_CHARS + 500);
  });
});
