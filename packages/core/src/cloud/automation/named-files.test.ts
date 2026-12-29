import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { namedPathProblem, readNamedFile, stateNameProblem, type NamedFileRules } from './named-files.js';

/** F17 slice 4: only files the person named, one by one, are ever read. */
describe('named files', () => {
  let home = '';
  let folder = '';
  const at = (name: string) => join(folder, name);
  const write = (name: string, text = 'x\n') => {
    writeFileSync(at(name), text);
    return at(name);
  };
  const read = (path: string, more: Partial<NamedFileRules> = {}) =>
    readNamedFile(path, { home, role: 'source', maxBytes: 100, ...more });

  beforeAll(() => {
    home = realpathSync.native(homedir());
    folder = mkdtempSync(join(home, 'named-files-'));
    mkdirSync(at('sub'));
    write('check.py', 'print(1)\n');
    write('sub/seen.json', '{}\n');
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('reads a plain file named in full', () => {
    expect(read(at('check.py')).bytes.toString()).toBe('print(1)\n');
  });

  it('refuses a folder, a glob, a link and a path that is not its own', () => {
    expect(() => read(at('sub'))).toThrow(/folder is never sent/);
    expect(() => read(at('*.py'))).toThrow(/pattern/);
    expect(() => read(at('check.p?'))).toThrow(/pattern/);
    symlinkSync(at('check.py'), at('link.py'));
    expect(() => read(at('link.py'))).toThrow(/link is never followed/);
    symlinkSync(at('sub'), at('linked'));
    expect(() => read(at('linked/seen.json'))).toThrow(/through a link/);
    write('twin.py');
    linkSync(at('twin.py'), at('twin2.py'));
    expect(() => read(at('twin2.py'))).toThrow(/hard link/);
    expect(() => read(`${folder}/sub/../check.py`)).toThrow(/Not a full path/);
    expect(() => read('check.py')).toThrow(/Not a full path/);
    expect(() => read(at('gone.py'))).toThrow(/No such file/);
  });

  it('refuses anything outside home, in a credential folder or in Sideboard’s data', () => {
    expect(() => read('/etc/hosts')).toThrow(/under your home folder/);
    for (const dir of ['.ssh', '.aws', '.git', '.sideboard', 'Library/LaunchAgents']) {
      expect(namedPathProblem(`${home}/${dir}/file`, home)).toMatch(/folder is sent/);
    }
    expect(() => read(at('sub/seen.json'), { privateDirs: [at('sub')] })).toThrow(/own data/);
    expect(() => read(at('check.py'), { maxBytes: 3 })).toThrow(/Too large/);
  });

  it('takes data only as a state file', () => {
    const state = (path: string) => read(path, { role: 'state' });
    expect(state(at('sub/seen.json')).bytes.toString()).toBe('{}\n');
    for (const name of ['a.py', 'a.sh', 'a.JS', 'a.command', 'Makefile', '.zshrc', 'a.php', 'a.kts', 'a.mm', 'a.zip', 'package.json', '.gitconfig']) {
      expect(stateNameProblem(at(name))).toMatch(/data only/);
    }
    expect(() => state(at('check.py'))).toThrow(/data only/);
    write('run', '#!/bin/sh\n');
    expect(() => state(at('run'))).toThrow(/cannot be a script/);
    write('tool.dat');
    chmodSync(at('tool.dat'), 0o755);
    expect(() => state(at('tool.dat'))).toThrow(/cannot be executable/);
  });
});
