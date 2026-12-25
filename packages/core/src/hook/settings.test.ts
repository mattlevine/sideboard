import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  hasRepoHook,
  hasWorkspaceHook,
  getRepoSetupInfo,
  loadRepoSettings,
  runsOn,
  loadWorkspaceSettings,
  settingsSourceLabel,
} from './settings.js';

describe('loadRepoSettings', () => {
  it('prefers .sideboard/settings.toml over .conductor', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-settings-'));
    mkdirSync(join(root, '.sideboard'));
    mkdirSync(join(root, '.conductor'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `[scripts]\nsetup = "echo sideboard"\n`,
    );
    writeFileSync(
      join(root, '.conductor', 'settings.toml'),
      `[scripts]\nsetup = "echo conductor"\n`,
    );

    const settings = loadRepoSettings(root);
    expect(settings?.source).toBe('sideboard');
    expect(settings?.setup).toBe('echo sideboard');
    expect(settingsSourceLabel(root)).toBe('.sideboard/settings.toml');
    expect(hasRepoHook(root)).toBe(true);
  });

  it('falls back to .conductor/settings.toml', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-settings-'));
    mkdirSync(join(root, '.conductor'));
    writeFileSync(
      join(root, '.conductor', 'settings.toml'),
      `
[scripts]
setup = "pnpm install"
archive = "echo cleanup"
run_mode = "nonconcurrent"

[scripts.run.dev]
command = "PORT=\${CONDUCTOR_PORT:-3000} pnpm dev"
default = true
icon = "play"
available_in = [ "local" ]

[scripts.run.test]
command = "pnpm test:watch"
icon = "test-tube"
`,
    );

    const settings = loadRepoSettings(root);
    expect(settings?.source).toBe('conductor');
    expect(settings?.setup).toBe('pnpm install');
    expect(settings?.archive).toBe('echo cleanup');
    expect(settings?.runMode).toBe('nonconcurrent');
    expect(settings?.runScripts[0]?.name).toBe('dev');
    expect(settings?.runScripts[0]?.default).toBe(true);
    expect(settings?.runScripts[0]?.icon).toBe('play');
    expect(settings?.runScripts[0]?.availableIn).toEqual(['local']);
    expect(settings?.runScripts[1]?.name).toBe('test');
  });

  it('reads optional scripts.run preview=window', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-preview-toml-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `[scripts.run.dev]\ncommand = "pnpm --filter desktop dev"\npreview = "window"\n`,
    );
    const settings = loadRepoSettings(root);
    expect(settings?.runScripts[0]?.preview).toBe('window');
  });

  it('reads [prompts] create_pr and resolve_merge_conflicts', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-prompts-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `
[prompts]
create_pr = "Write a concise PR description with test results."
resolve_merge_conflicts = "Preserve user changes unless obsolete."
rename_branch = "Use a short kebab-case branch name."
`,
    );
    const settings = loadRepoSettings(root);
    expect(settings?.prompts).toEqual({
      renameBranch: 'Use a short kebab-case branch name.',
      createPr: 'Write a concise PR description with test results.',
      general: undefined,
      resolveMergeConflicts: 'Preserve user changes unless obsolete.',
    });
    expect(getRepoSetupInfo(root).prompts?.createPr).toBe(
      'Write a concise PR description with test results.',
    );
  });

  it('reads worktrees.root override with ~ expansion', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-settings-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.toml'),
      `[worktrees]\nroot = "~/custom-sideboard-wts"\n`,
    );
    const settings = loadRepoSettings(root);
    expect(settings?.worktreesRoot?.endsWith('custom-sideboard-wts')).toBe(true);
    expect(settings?.worktreesRoot?.includes('~')).toBe(false);
  });
});

describe('getRepoSetupInfo', () => {
  it('reports missing config', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-info-'));
    expect(getRepoSetupInfo(root)).toEqual({
      hasConfig: false,
      hasSetupScript: false,
      hasSettingsToml: false,
      configLabel: null,
    });
  });

  it('reports config without setup script', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-info-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(join(root, '.sideboard', 'settings.toml'), `[scripts.run.dev]\ncommand = "pnpm dev"\n`);
    expect(getRepoSetupInfo(root)).toEqual({
      hasConfig: true,
      hasSetupScript: false,
      hasSettingsToml: true,
      configLabel: '.sideboard/settings.toml (worktree)',
    });
  });

  it('reports config with setup script', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-info-'));
    mkdirSync(join(root, '.conductor'));
    writeFileSync(
      join(root, '.conductor', 'settings.toml'),
      `[scripts]\nsetup = "pnpm install"\n`,
    );
    expect(getRepoSetupInfo(root)).toEqual({
      hasConfig: true,
      hasSetupScript: true,
      hasSettingsToml: true,
      configLabel: '.conductor/settings.toml (worktree)',
    });
  });

  it('prefers worktree settings over main repo', () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-repo-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-wt-'));
    mkdirSync(join(repo, '.sideboard'));
    mkdirSync(join(wt, '.sideboard'));
    writeFileSync(join(repo, '.sideboard', 'settings.toml'), `[scripts]\nsetup = "echo repo"\n`);
    writeFileSync(join(wt, '.sideboard', 'settings.toml'), `[scripts]\nsetup = "echo wt"\n`);

    expect(loadWorkspaceSettings(wt, repo)?.setup).toBe('echo wt');
    expect(hasWorkspaceHook(wt, repo)).toBe(true);
    expect(getRepoSetupInfo(wt, repo).configLabel).toBe('.sideboard/settings.toml (worktree)');
  });

  it('inherits setup from the main repo when the worktree toml omits it', () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-repo-inherit-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-wt-inherit-'));
    mkdirSync(join(repo, '.sideboard'));
    mkdirSync(join(wt, '.conductor'));
    writeFileSync(
      join(repo, '.sideboard', 'settings.toml'),
      `[scripts]\nsetup = "pnpm install"\n`,
    );
    writeFileSync(
      join(wt, '.conductor', 'settings.toml'),
      `[scripts.run.dev]\ncommand = "pnpm dev"\ndefault = true\n`,
    );

    expect(loadWorkspaceSettings(wt, repo)?.setup).toBe('pnpm install');
    expect(loadWorkspaceSettings(wt, repo)?.runScripts[0]?.command).toBe('pnpm dev');
    expect(getRepoSetupInfo(wt, repo).hasSetupScript).toBe(true);
  });

  it('falls back to main repo when worktree has no config', () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-repo-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-wt-'));
    mkdirSync(join(repo, '.sideboard'));
    writeFileSync(
      join(repo, '.sideboard', 'settings.toml'),
      `[scripts]\nsetup = "echo repo"\n[scripts.run.dev]\ncommand = "pnpm dev"\ndefault = true\n`,
    );

    expect(loadWorkspaceSettings(wt, repo)?.setup).toBe('echo repo');
    expect(getRepoSetupInfo(wt, repo)).toEqual({
      hasConfig: true,
      hasSetupScript: true,
      hasSettingsToml: true,
      configLabel: '.sideboard/settings.toml (main repo)',
    });
  });

  it('treats .cursor/worktrees.json as a setup script', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-cursor-'));
    mkdirSync(join(root, '.cursor'));
    writeFileSync(
      join(root, '.cursor', 'worktrees.json'),
      JSON.stringify({ 'setup-worktree': ['echo hi'] }),
    );
    expect(getRepoSetupInfo(root)).toEqual({
      hasConfig: true,
      hasSetupScript: true,
      hasSettingsToml: false,
      configLabel: '.cursor/worktrees.json (worktree)',
    });
  });

  it('treats script/setup as a setup script', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-script-'));
    mkdirSync(join(root, 'script'));
    writeFileSync(join(root, 'script', 'setup'), '#!/bin/bash\necho hi\n');
    expect(getRepoSetupInfo(root)).toEqual({
      hasConfig: true,
      hasSetupScript: true,
      hasSettingsToml: false,
      configLabel: 'script/setup (worktree)',
    });
  });

  it('does not treat settings.local.toml as committed settings.toml', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-setup-local-only-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(
      join(root, '.sideboard', 'settings.local.toml'),
      `[scripts.run.dev]\ncommand = "pnpm dev"\n`,
    );
    expect(getRepoSetupInfo(root).hasSettingsToml).toBe(false);
    expect(getRepoSetupInfo(root).hasConfig).toBe(true);
  });
});

describe('sides and cloud setup (C5)', () => {
  const load = (toml: string) => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-sides-'));
    mkdirSync(join(root, '.sideboard'));
    writeFileSync(join(root, '.sideboard', 'settings.toml'), toml);
    return loadRepoSettings(root);
  };

  it('reads scripts.setup_cloud, and available_in as a list or one side', () => {
    const settings = load(
      `[scripts]\nsetup = "make mac"\nsetup_cloud = "make linux"\n` +
        `[scripts.run.game]\ncommand = "a"\navailable_in = ["local"]\n` +
        `[scripts.run.lint]\ncommand = "b"\navailable_in = "cloud"\n` +
        `[scripts.run.test]\ncommand = "c"\n` +
        `[scripts.run.odd]\ncommand = "d"\navailable_in = ["elsewhere"]\n`,
    );
    expect(settings).toMatchObject({ setup: 'make mac', setupCloud: 'make linux' });
    const on = (side: 'local' | 'cloud') => settings!.runScripts.filter((s) => runsOn(s, side)).map((s) => s.name);
    expect(on('local')).toEqual(['game', 'test', 'odd']);
    expect(on('cloud')).toEqual(['lint', 'test', 'odd']);
  });

  it('reads [network] mac_only as hosts, with no path or sign-in', () => {
    const settings = load(
      `[network]\nmac_only = ["https://user:secretpw@Registry.Corp.Example:8443/npm/?t=1", "*.internal.example", "db:5432", "10.0.0.0/8", "not a host", 7, "registry.corp.example"]\n`,
    );
    expect(settings?.macOnly).toEqual(['registry.corp.example', '*.internal.example', 'db', '10.0.0.0/8']);
  });
});

describe('settings.local.toml', () => {
  it('overlays local run scripts on committed settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-local-'));
    mkdirSync(join(root, '.conductor'));
    writeFileSync(
      join(root, '.conductor', 'settings.toml'),
      `[scripts]\nsetup = "pnpm install"\n`,
    );
    writeFileSync(
      join(root, '.conductor', 'settings.local.toml'),
      `[scripts.run.dev]\ncommand = "pnpm dev:local"\ndefault = true\nicon = "play"\n`,
    );

    const settings = loadRepoSettings(root);
    expect(settings?.setup).toBe('pnpm install');
    expect(settings?.runScripts).toEqual([
      { name: 'dev', command: 'pnpm dev:local', default: true, icon: 'play' },
    ]);
  });

  it('applies main-repo settings.local.toml to a worktree (Conductor parity)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'sideboard-repo-local-'));
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-wt-local-'));
    mkdirSync(join(repo, '.conductor'));
    mkdirSync(join(wt, '.conductor'));
    // Worktree has committed snapshot without run scripts (common mid-migration).
    writeFileSync(
      join(wt, '.conductor', 'settings.toml'),
      `[scripts]\nsetup = "pnpm install"\n`,
    );
    // Machine-local on main checkout — Conductor applies this to every workspace.
    writeFileSync(
      join(repo, '.conductor', 'settings.local.toml'),
      `[scripts.run.dev]\ncommand = "pnpm --filter web dev"\ndefault = true\n`,
    );

    const settings = loadWorkspaceSettings(wt, repo);
    expect(settings?.setup).toBe('pnpm install');
    expect(settings?.runScripts[0]?.command).toBe('pnpm --filter web dev');
    expect(hasWorkspaceHook(wt, repo)).toBe(true);
  });

  it('loads run scripts from settings.local.toml alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'sideboard-local-only-'));
    mkdirSync(join(root, '.conductor'));
    writeFileSync(
      join(root, '.conductor', 'settings.local.toml'),
      `[scripts.run.dev]\ncommand = "pnpm dev"\ndefault = true\n`,
    );
    expect(loadRepoSettings(root)?.runScripts[0]?.name).toBe('dev');
    expect(hasRepoHook(root)).toBe(true);
  });
});
