import { describe, expect, it } from 'vitest';
import { toolChipLabel, toolChips } from './tool-label';

describe('toolChipLabel', () => {
  it('drops the MCP server prefix and reads as words', () => {
    expect(toolChipLabel('mcp__sideboard__create_workspace')).toBe('Create workspace');
    expect(toolChipLabel('mcp__sideboard__show_plan')).toBe('Show plan');
    expect(toolChipLabel('mcp__custom-user-tools__present_artifact')).toBe('Present artifact');
    expect(toolChipLabel('mcp__claude_ai_Linear__list_issues')).toBe('List issues');
  });

  it('keeps built-in tool names', () => {
    expect(toolChipLabel('Bash')).toBe('Bash');
    expect(toolChipLabel('WebFetch')).toBe('WebFetch');
  });

  it('handles empty names', () => {
    expect(toolChipLabel('')).toBe('Tool');
    expect(toolChipLabel(undefined)).toBe('Tool');
  });
});

describe('toolChips', () => {
  const tool = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    ({ type: 'tool', id, name, status: 'done', ...extra }) as const;

  it('merges repeated tools into one chip with a count', () => {
    const chips = toolChips([
      tool('1', 'mcp__sideboard__create_workspace', { detail: 'a' }),
      tool('2', 'mcp__sideboard__create_workspace', { detail: 'b' }),
      tool('3', 'mcp__sideboard__show_plan'),
    ]);
    expect(chips.map((c) => [toolChipLabel(c.part.name), c.count])).toEqual([
      ['Create workspace', 2],
      ['Show plan', 1],
    ]);
  });

  it('prefers edited files and merges edits to the same file', () => {
    const chips = toolChips([
      tool('1', 'Read', { filePath: 'a.ts' }),
      tool('2', 'Edit', { filePath: 'b.ts' }),
      tool('3', 'Edit', { filePath: 'b.ts' }),
    ]);
    expect(chips.map((c) => [c.part.filePath, c.count])).toEqual([
      ['a.ts', 1],
      ['b.ts', 2],
    ]);
  });
});
