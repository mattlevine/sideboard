// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { Sidebar } from './Sidebar';
import { GlobalBoard } from './GlobalBoard';

// The sidebar Orchestration + asks for the create-orchestrator dialog
// (`orchestrator`); the board's New orchestration asks for the Lead
// (`orchestration`). `routeCreateRequest` (lib/create-route.test.ts) maps each.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function orchestration(id: string): Thread {
  return {
    id,
    title: id,
    status: 'idle',
    sourceType: 'orchestration',
    sourceRef: `goal for ${id}`,
    repoPath: '__global__',
    worktreePath: '/g',
    parentThreadId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    agent: 'claude',
    messages: [],
    queue: [],
  } as unknown as Thread;
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  // No lead yet and no review PRs; optional host calls (connector, MCP, cloud status) are absent.
  (window as unknown as { sideboard: unknown }).sideboard = {
    getLeadAgent: () => Promise.resolve({ threadId: null }),
    needsYouReviewPrs: () => Promise.resolve({ prs: [], ready: true }),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(el: ReturnType<typeof createElement>) {
  await act(async () => root.render(el));
}

function click(selector: string) {
  const btn = container.querySelector<HTMLButtonElement>(selector);
  expect(btn, selector).not.toBeNull();
  act(() => btn!.click());
}

function renderSidebar(threads: Thread[], onNew: (repoPath?: string, mode?: string) => void) {
  const noop = () => {};
  return render(
    createElement(Sidebar, {
      threads,
      selectedId: null,
      view: 'board',
      multiSelected: new Set<string>(),
      repoPath: '',
      onShowBoard: noop,
      onShowNeedsYou: noop,
      onShowOrgChart: noop,
      onShowAutomations: noop,
      onSelect: noop,
      onNew,
      onPickRepo: noop,
      onToggleSidebar: noop,
    }),
  );
}

describe('New orchestration entry points', () => {
  it('the Orchestration header + asks for the create-orchestrator dialog with no orchestrations yet', async () => {
    const onNew = vi.fn();
    await renderSidebar([], onNew);
    click('.sidebar-orchestration button[aria-label="New orchestrator"]');
    expect(onNew).toHaveBeenCalledWith(undefined, 'orchestrator');
  });

  it('the Orchestration header + asks for the create-orchestrator dialog with orchestrations listed', async () => {
    const onNew = vi.fn();
    await renderSidebar([orchestration('o1')], onNew);
    click('.sidebar-orchestration button[aria-label="New orchestrator"]');
    expect(onNew).toHaveBeenCalledWith(undefined, 'orchestrator');
  });

  it("the board's New orchestration asks for the Lead", async () => {
    const onNew = vi.fn();
    const noop = () => {};
    await render(
      createElement(GlobalBoard, {
        threads: [],
        runtime: null,
        onOpenThread: noop,
        onCreatedThread: noop,
        onAddToBoard: noop,
        onNew,
        onRefresh: noop,
        onArchive: noop,
      }),
    );
    const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New orchestration');
    expect(btn).toBeDefined();
    act(() => btn!.click());
    expect(onNew).toHaveBeenCalledWith(undefined, 'orchestration');
  });
});
