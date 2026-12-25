import { describe, expect, it } from 'vitest';
import { defaultStackConfig, formatStackConfig, parseStackConfig } from './stack-config.js';

describe('stack.toml', () => {
  it('round-trips the defaults', () => {
    const config = defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'matt-stack' });
    expect(parseStackConfig(formatStackConfig(config))).toEqual(config);
  });

  it('opens web egress by default, and keeps a file that asks for the allowlist', () => {
    const made = defaultStackConfig({ name: 'matt', release: '0.1.1', org: 'o' });
    expect(made.workspaces.egress).toBe('full');
    const text = formatStackConfig(made);
    expect(parseStackConfig(text).workspaces.egress).toBe('full');
    expect(parseStackConfig(text.replace(/^egress        = .*$/m, '')).workspaces.egress).toBe('full');
    const listed = parseStackConfig(text.replace('egress        = "full"', 'egress        = "allowlist"'));
    expect(listed.workspaces.egress).toBe('allowlist');
    expect(parseStackConfig(formatStackConfig(listed)).workspaces.egress).toBe('allowlist');
  });

  it('refuses what the preview does not allow, and bad names', () => {
    const base = formatStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'o' }));
    expect(() => parseStackConfig(base.replace('egress        = "full"', 'egress = "none"'))).toThrow('not available in the preview');
    expect(() => parseStackConfig(base.replace('idle_mode     = "stop"', 'idle_mode = "suspend"'))).toThrow('not available in the preview');
    expect(() => parseStackConfig(base.replace('name     = "matt"', 'name = "Matt Host"'))).toThrow('name must be');
    expect(() => parseStackConfig(base.replace('sizes                = ["medium", "large"]', 'sizes = ["performance-8x"]'))).toThrow('[limits] sizes');
    expect(() => parseStackConfig(base.replace('org    = "o"', ''))).toThrow('org is required');
  });
});
