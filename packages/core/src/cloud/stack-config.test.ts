import { describe, expect, it } from 'vitest';
import { defaultStackConfig, formatStackConfig, parseStackConfig } from './stack-config.js';

describe('stack.toml', () => {
  it('round-trips the defaults', () => {
    const config = defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'matt-stack' });
    expect(parseStackConfig(formatStackConfig(config))).toEqual(config);
  });

  it('writes egress = "open", and ignores an earlier release’s allowlist settings with a notice (S2 check 20, core half)', () => {
    const made = defaultStackConfig({ name: 'matt', release: '0.1.1', org: 'o' });
    const text = formatStackConfig(made);
    expect(text).toContain('egress        = "open"');
    expect(text).not.toContain('egress_allow');
    expect(parseStackConfig(text).notices).toEqual([]);
    expect(parseStackConfig(text.replace(/^egress        = .*$/m, '')).notices).toEqual([]);
    // What earlier releases wrote into every file: the allowlist, with nothing added to it.
    const old = text.replace(/^egress        = .*$/m, 'egress = "allowlist"\negress_allow = []');
    expect(parseStackConfig(old).notices).toEqual(['stack.toml: [workspaces] egress = "allowlist" is ignored. There is no allowlist: cloud workspaces reach the public web.']);
    const added = parseStackConfig(old.replace('egress_allow = []', 'egress_allow = ["pkg.example.dev"]'));
    expect(added.notices).toHaveLength(2);
    expect(added.notices[1]).toContain('egress_allow is ignored');
    // Ignored, so its contents are not checked either.
    expect(parseStackConfig(old.replace('egress_allow = []', 'egress_allow = "not a list"')).notices).toHaveLength(2);
    expect(formatStackConfig(added)).not.toMatch(/allowlist|egress_allow/);
  });

  it('refuses what the preview does not allow, and bad names', () => {
    const base = formatStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'o' }));
    expect(() => parseStackConfig(base.replace('egress        = "open"', 'egress = "none"'))).toThrow('not available in the preview');
    expect(() => parseStackConfig(base.replace('idle_mode     = "stop"', 'idle_mode = "suspend"'))).toThrow('not available in the preview');
    expect(() => parseStackConfig(base.replace('name     = "matt"', 'name = "Matt Host"'))).toThrow('name must be');
    expect(() => parseStackConfig(base.replace('sizes                = ["medium", "large"]', 'sizes = ["performance-8x"]'))).toThrow('[limits] sizes');
    expect(() => parseStackConfig(base.replace('org    = "o"', ''))).toThrow('org is required');
  });
});
