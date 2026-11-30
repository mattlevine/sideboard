import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPersonPost } from '../store/person-post.js';
import { postToPersonResult, registerPostToPersonTool } from './person-post-tools.js';

describe('postToPersonResult', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-post-tool-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('writes the person post for the calling thread', () => {
    const result = postToPersonResult('  Hello from the agent.  ', 'thread-1');
    expect(result).toMatchObject({ ok: true, text: 'Hello from the agent.' });
    expect(readPersonPost('thread-1')?.text).toBe('Hello from the agent.');
  });

  it('errors without a thread id', () => {
    expect(postToPersonResult('hi', '')).toEqual({
      ok: false,
      error: 'post_to_person needs SIDEBOARD_THREAD_ID (injected Sideboard MCP only)',
    });
  });

  it('errors on empty text', () => {
    expect(postToPersonResult('   ', 'thread-1')).toEqual({
      ok: false,
      error: 'post_to_person requires non-empty text',
    });
  });
});

describe('registerPostToPersonTool', () => {
  it('skips registration when the catalog omits the tool', () => {
    let called = false;
    const server = {
      tool: () => {
        called = true;
      },
    };
    registerPostToPersonTool(server as never, new Set(['ask_user']));
    expect(called).toBe(false);
  });

  it('registers when the catalog includes post_to_person', () => {
    const names: string[] = [];
    const server = {
      tool: (name: string) => {
        names.push(name);
      },
    };
    registerPostToPersonTool(server as never, new Set(['post_to_person']));
    expect(names).toEqual(['post_to_person']);
  });
});
