import { describe, expect, it } from 'vitest';
import {
  isMcpAppCandidateName,
  matchAgentMcpTool,
  mcpAppsAgent,
  pickMatchedTool,
} from './app-agents.js';

describe('mcpAppsAgent', () => {
  it('supports every local agent and not hosted Brightsy', () => {
    for (const agent of ['claude', 'codex', 'cursor', 'opencode', 'acp']) {
      expect(mcpAppsAgent(agent)).toBe(agent);
    }
    expect(mcpAppsAgent('brightsy')).toBeNull();
    expect(mcpAppsAgent(undefined)).toBeNull();
  });
});

describe('isMcpAppCandidateName', () => {
  it('skips Sideboard tools and agent built-ins', () => {
    expect(isMcpAppCandidateName('codex', 'mcp__scholar__get_next_step')).toBe(true);
    expect(isMcpAppCandidateName('codex', 'mcp__sideboard__ask_user')).toBe(false);
    expect(isMcpAppCandidateName('claude', 'mcp__sideboard_rpc__wait_for_job')).toBe(false);
    expect(isMcpAppCandidateName('opencode', 'sideboard_rpc_present_artifact')).toBe(false);
    expect(isMcpAppCandidateName('cursor', 'mcp__custom-user-tools__read')).toBe(false);
    expect(isMcpAppCandidateName('cursor', 'mcp__brightsy_examples__run')).toBe(false);
    expect(isMcpAppCandidateName('codex', 'Bash')).toBe(false);
    expect(isMcpAppCandidateName('opencode', 'scholar_get_next_step')).toBe(true);
    expect(isMcpAppCandidateName('opencode', 'read')).toBe(false);
    expect(isMcpAppCandidateName('opencode', 'apply_patch')).toBe(false);
    expect(isMcpAppCandidateName('opencode', 'wait_for_job')).toBe(false);
    expect(isMcpAppCandidateName('acp', 'scholar/get_next_step')).toBe(true);
    expect(isMcpAppCandidateName('acp', 'get_next_step (scholar MCP Server)')).toBe(true);
    expect(isMcpAppCandidateName('acp', 'Read file')).toBe(false);
    expect(isMcpAppCandidateName('brightsy', 'mcp__scholar__x')).toBe(false);
  });
});

describe('matchAgentMcpTool', () => {
  const servers = ['scholar', 'Scholar Pro', 'dice'];

  it('matches Claude and Codex `mcp__server__tool`, raw or sanitized', () => {
    expect(matchAgentMcpTool('codex', 'mcp__scholar__get_next_step', servers)).toEqual({
      server: 'scholar',
      tool: 'get_next_step',
    });
    expect(matchAgentMcpTool('claude', 'mcp__Scholar_Pro__plan', servers)).toEqual({
      server: 'Scholar Pro',
      tool: 'plan',
    });
    expect(matchAgentMcpTool('codex', 'mcp__other__x', servers)).toBeNull();
  });

  it('matches a Cursor provider id with a scope prefix', () => {
    expect(matchAgentMcpTool('cursor', 'mcp__user-scholar__get_next_step', servers)).toEqual({
      server: 'scholar',
      tool: 'get_next_step',
    });
    expect(matchAgentMcpTool('cursor', 'mcp__project-0-repo-dice__roll', servers)).toEqual({
      server: 'dice',
      tool: 'roll',
    });
    expect(matchAgentMcpTool('codex', 'mcp__user-scholar__get_next_step', servers)).toBeNull();
  });

  it('matches OpenCode `<server>_<tool>` on the longest server', () => {
    expect(matchAgentMcpTool('opencode', 'Scholar_Pro_plan', servers)).toEqual({
      server: 'Scholar Pro',
      tool: 'plan',
    });
    expect(matchAgentMcpTool('opencode', 'dice_roll', servers)).toEqual({ server: 'dice', tool: 'roll' });
    expect(matchAgentMcpTool('opencode', 'dice_', servers)).toBeNull();
  });

  it('reads an ACP title that names the server next to the tool', () => {
    expect(matchAgentMcpTool('acp', 'scholar/get_next_step', servers)).toMatchObject({
      server: 'scholar',
      tool: 'get_next_step',
      fuzzy: true,
    });
    expect(matchAgentMcpTool('acp', 'roll (dice MCP Server)', servers)).toMatchObject({
      server: 'dice',
      tool: 'roll',
    });
    expect(matchAgentMcpTool('acp', 'Read dice.ts', servers)).toBeNull();
  });
});

describe('pickMatchedTool', () => {
  const tools = [
    { name: 'get-next-step', resourceUri: 'ui://scholar/study.html' },
    { name: 'list', resourceUri: null },
  ];

  it('maps a sanitized name back to the real tool', () => {
    expect(pickMatchedTool({ server: 's', tool: 'get-next-step' }, tools)?.name).toBe('get-next-step');
    expect(pickMatchedTool({ server: 's', tool: 'missing' }, tools)).toBeUndefined();
    expect(pickMatchedTool({ server: 's', tool: 'GET-NEXT-STEP', fuzzy: true }, tools)?.name).toBe(
      'get-next-step',
    );
  });
});
