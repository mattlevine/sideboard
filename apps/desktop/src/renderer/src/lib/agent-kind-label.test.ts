import { describe, expect, it } from 'vitest';
import { ACP_HARNESS_LABELS, AGENT_KIND_LABELS, agentKindLabel, isAcpHarness } from './agent-kind-label';

describe('agentKindLabel', () => {
  it('uses the short product name, not the raw kind id', () => {
    expect(agentKindLabel('claude')).toBe('Claude');
    expect(agentKindLabel('codex')).toBe('Codex');
    expect(agentKindLabel('opencode')).toBe('OpenCode');
    expect(agentKindLabel('cursor')).toBe('Grok Build');
    expect(agentKindLabel('brightsy')).toBe('Brightsy');
    expect(agentKindLabel('acp')).toBe('ACP');
    expect(agentKindLabel('acp', 'gemini')).toBe('Gemini CLI');
    expect(agentKindLabel('acp', 'copilot')).toBe('Copilot CLI');
    expect(agentKindLabel('acp', 'antigravity')).toBe('Antigravity CLI');
    expect(agentKindLabel('acp', 'agy')).toBe('ACP');
  });

  it('knows every ACP harness', () => {
    expect(Object.keys(ACP_HARNESS_LABELS)).toEqual(['copilot', 'antigravity']);
    // Old chats keep their name, but Gemini CLI is not a harness any more.
    expect(isAcpHarness('gemini')).toBe(false);
    expect(isAcpHarness('antigravity')).toBe(true);
    expect(isAcpHarness('toString')).toBe(false);
    expect(isAcpHarness(null)).toBe(false);
  });

  it('covers every known agent kind', () => {
    expect(Object.keys(AGENT_KIND_LABELS).sort()).toEqual(
      ['acp', 'brightsy', 'claude', 'codex', 'cursor', 'opencode'].sort(),
    );
  });

  it('falls back to the raw id for unknown agents', () => {
    expect(agentKindLabel('mystery')).toBe('mystery');
  });
});
