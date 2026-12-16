import { describe, expect, it } from 'vitest';
import type { MessagePart } from '@sideboard-ai/core';
import {
  isVisibleMcpAppPart,
  persistentTracePartIndexes,
  phaseDurationMs,
  traceDurationMs,
  splitTurnPhases,
} from './turn-phases';

describe('splitTurnPhases', () => {
  it('interleaves thought, mid-turn text, work, and the outcome', () => {
    const parts: MessagePart[] = [
      { type: 'thinking', text: 'plan the edit' },
      { type: 'text', text: 'I will update the handler.' },
      { type: 'tool', id: 't1', name: 'Read', status: 'done', description: 'Read foo.ts' },
      { type: 'tool', id: 't2', name: 'Edit', status: 'done', description: 'Edit foo.ts' },
      { type: 'text', text: 'Done — the handler now returns 200.' },
    ];
    expect(splitTurnPhases(parts).map((p) => p.kind)).toEqual([
      'trace',
      'text',
      'trace',
      'text',
    ]);
    const texts = splitTurnPhases(parts).filter((p) => p.kind === 'text');
    expect(texts[0]?.kind === 'text' && texts[0].text).toBe('I will update the handler.');
    expect(texts[1]?.kind === 'text' && texts[1].text).toBe(
      'Done — the handler now returns 200.',
    );
  });

  it('groups thinking and tools when there is no agent text between them', () => {
    const parts: MessagePart[] = [
      { type: 'thinking', text: 'plan the edit' },
      { type: 'tool', id: 't1', name: 'Read', status: 'done', description: 'Read foo.ts' },
      { type: 'thinking', text: 'apply the patch' },
      { type: 'tool', id: 't2', name: 'Edit', status: 'done', description: 'Edit foo.ts' },
      { type: 'text', text: 'Done — the handler now returns 200.' },
    ];
    const phases = splitTurnPhases(parts);
    expect(phases.map((p) => p.kind)).toEqual(['trace', 'text']);
    expect(phases[0]?.kind === 'trace' && phases[0].parts.map((p) => p.type)).toEqual([
      'thinking',
      'tool',
      'thinking',
      'tool',
    ]);
  });

  it('skips present_plan / ask_user tools so they do not become a work block', () => {
    const parts: MessagePart[] = [
      { type: 'thinking', text: 'ask' },
      {
        type: 'tool',
        id: 'p1',
        name: 'mcp__sideboard__present_plan',
        status: 'done',
      },
      { type: 'text', text: 'Here is the plan.' },
    ];
    expect(splitTurnPhases(parts).map((p) => p.kind)).toEqual(['trace', 'text']);
  });

  it('keeps a Skill tool in the work trace instead of the answer body', () => {
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 's1',
        name: 'Skill',
        status: 'done',
        description: 'Using /long-running',
      },
      { type: 'text', text: 'Detached the pack and waiting on the job.' },
    ];
    const phases = splitTurnPhases(parts);
    expect(phases.map((p) => p.kind)).toEqual(['trace', 'text']);
    expect(phases[0]?.kind === 'trace' && phases[0].parts[0]).toMatchObject({
      type: 'tool',
      name: 'Skill',
    });
    expect(phases[1]?.kind === 'text' && phases[1].text).toBe(
      'Detached the pack and waiting on the job.',
    );
  });

  it('does not treat nested tool-use stream text as the parent answer', () => {
    const parts: MessagePart[] = [
      {
        type: 'text',
        text: 'thegitdiffforthecommitmessage',
        parentId: 'task1',
      },
      { type: 'text', text: 'I will replace the spinner with a skeleton.' },
    ];
    const phases = splitTurnPhases(parts);
    expect(phases.map((p) => p.kind)).toEqual(['text']);
    expect(phases[0]?.kind === 'text' && phases[0].text).toBe(
      'I will replace the spinner with a skeleton.',
    );
  });

  it('keeps a Compact tool in the work trace instead of the answer body', () => {
    const parts: MessagePart[] = [
      {
        type: 'tool',
        id: 'c1',
        name: 'Compact',
        status: 'done',
        description: 'Summarized conversation',
      },
      { type: 'text', text: 'Picking up after compact.' },
    ];
    const phases = splitTurnPhases(parts);
    expect(phases.map((p) => p.kind)).toEqual(['trace', 'text']);
    expect(phases[0]?.kind === 'trace' && phases[0].parts[0]).toMatchObject({
      type: 'tool',
      name: 'Compact',
    });
  });
});

describe('persistentTracePartIndexes', () => {
  const dice: MessagePart = {
    type: 'tool',
    id: 'toolu_1',
    name: 'mcp__dice__roll',
    status: 'done',
  };
  const read: MessagePart = {
    type: 'tool',
    id: 't1',
    name: 'Read',
    status: 'done',
  };
  const sideboard: MessagePart = {
    type: 'tool',
    id: 's1',
    name: 'mcp__sideboard__get_chat',
    status: 'done',
  };

  it('keeps finished Claude MCP Apps visible after later assistant text', () => {
    const parts: MessagePart[] = [
      { type: 'thinking', text: 'roll' },
      dice,
      read,
      { type: 'text', text: 'You rolled a 6.' },
    ];
    expect(splitTurnPhases(parts).map((p) => p.kind)).toEqual(['trace', 'text']);
    const trace = splitTurnPhases(parts)[0];
    expect(trace?.kind).toBe('trace');
    if (trace?.kind !== 'trace') return;
    expect(persistentTracePartIndexes(trace.parts, 'claude')).toEqual([1]);
    expect(isVisibleMcpAppPart(dice, 'claude')).toBe(true);
    expect(isVisibleMcpAppPart(dice, 'cursor')).toBe(true);
    expect(isVisibleMcpAppPart(dice, 'codex')).toBe(true);
    expect(isVisibleMcpAppPart(dice, 'brightsy')).toBe(false);
    expect(isVisibleMcpAppPart({ ...dice, name: 'dice_roll' }, 'opencode')).toBe(true);
    expect(isVisibleMcpAppPart({ ...dice, name: 'bash' }, 'opencode')).toBe(false);
    expect(isVisibleMcpAppPart({ ...dice, name: 'mcp__custom-user-tools__read' }, 'cursor')).toBe(false);
    expect(isVisibleMcpAppPart({ ...dice, status: 'running' }, 'claude')).toBe(false);
    expect(isVisibleMcpAppPart(sideboard, 'claude')).toBe(false);
    expect(isVisibleMcpAppPart({ ...dice, name: 'mcp__sideboard_rpc__wait_for_job' }, 'claude')).toBe(false);
    expect(isVisibleMcpAppPart(read, 'claude')).toBe(false);
  });
});

describe('phaseDurationMs', () => {
  it('uses startedAt/updatedAt span', () => {
    expect(
      phaseDurationMs([
        { startedAt: 1000, updatedAt: 4000 },
        { startedAt: 2000, updatedAt: 63000 },
      ]),
    ).toBe(62000);
  });

  it('ticks from startedAt while live', () => {
    expect(
      phaseDurationMs([{ startedAt: 1000, updatedAt: 2000 }], {
        live: true,
        now: 1000 + 62_000,
      }),
    ).toBe(62_000);
  });
});

describe('traceDurationMs', () => {
  const parts = [
    { startedAt: 1000, updatedAt: 4000 },
    { startedAt: 2000, updatedAt: 245_000 },
  ];

  it("uses the turn's own duration for a turn's only trace, so header and footer agree", () => {
    expect(traceDurationMs(parts, { turnMs: 292_000, soleTrace: true, lastTrace: true })).toBe(292_000);
  });

  it('times each phase by its parts when text splits the turn', () => {
    expect(traceDurationMs(parts, { turnMs: 292_000, soleTrace: false, lastTrace: true })).toBe(244_000);
  });

  it("falls back to the turn's time only on the last phase when parts carry no times", () => {
    expect(traceDurationMs([{}], { turnMs: 5000, soleTrace: false, lastTrace: true })).toBe(5000);
    expect(traceDurationMs([{}], { turnMs: 5000, soleTrace: false, lastTrace: false })).toBeNull();
  });

  it('uses the part span when the turn has no recorded duration', () => {
    expect(traceDurationMs(parts, { turnMs: null, soleTrace: true, lastTrace: true })).toBe(244_000);
  });
});
