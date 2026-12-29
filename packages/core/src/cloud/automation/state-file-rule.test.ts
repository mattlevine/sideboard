import { describe, expect, it } from 'vitest';
import { stateNameProblem } from './named-files.js';
import { stateFileProblem } from './sandbox.js';

/** F17 slice 8: what a cloud run saves goes back to the Mac, so only data is a state file. */
describe('state files', () => {
  const at = (name: string) => `/Users/sam/watch/${name}`;

  it('takes data: known extensions, or a plain name with none', () => {
    for (const name of ['seen.json', 'log.jsonl', 'ids.TXT', 'rows.csv', 'last.state', 'cache.sqlite3', '.seen.json', 'cursor', 'last_run', '../.cache/watch/seen.json']) {
      expect(stateFileProblem(at(name)), name).toBeNull();
    }
  });

  it('takes nothing that runs, or that a tool reads as settings or instructions', () => {
    const refused = [
      'page.php', 'a.zip', 'x.pyc', 'x.pkl', 'a.PY', 'notes.md', 'ci.yml', 'pyproject.toml', 'app.ini', '.gitconfig', '.zshrc', '.npmrc',
      '.last', 'package.json', 'Package.JSON', 'claude.json', 'settings.json', 'mcp.json', '.mcp.json', 'requirements.txt', 'Makefile',
      'opencode.json', 'mcp-config.json', 'claude_desktop_config.json', 'devcontainer.json', 'firebase.json', 'Vercel.json', 'GNUmakefile',
      'config', '.claude/seen.json', '.vscode/seen.json', 'node_modules/seen.json', 'seen.json.sh', 'seen.',
    ];
    for (const name of refused) expect(stateFileProblem(at(name)), name).toMatch(/data only/);
    expect(stateFileProblem(at('cursor'), Buffer.from('#!/bin/sh\n'))).toMatch(/cannot be a script/);
  });

  it('is one rule on the Mac and in the machine', () => {
    for (const name of ['a.php', 'seen.json']) expect(stateNameProblem(at(name))).toBe(stateFileProblem(at(name)));
  });
});
