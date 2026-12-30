import { describe, expect, it } from 'vitest';
import { pathOutsideProject, pathsNamedIn, projectNamedIn } from './automation-project';

const projects = [
  { path: '/Users/sam/Projects/garden', name: 'garden' },
  { path: '/Users/sam/Projects/garden/tools', name: 'tools' },
];

describe('paths a prompt names', () => {
  it('reads home paths, without the punctuation around them', () => {
    expect(pathsNamedIn('cd ~/Projects/garden, then read `/Users/sam/notes/today.md`.')).toEqual([
      '~/Projects/garden',
      '/Users/sam/notes/today.md',
    ]);
    expect(pathsNamedIn('Summarize https://example.com/Users/list and src/index.ts')).toEqual([]);
  });

  it('suggests the innermost project that holds one, written either way', () => {
    expect(projectNamedIn('run /Users/sam/Projects/garden/tools/tidy.sh', projects)).toBe('/Users/sam/Projects/garden/tools');
    expect(projectNamedIn('cd ~/Projects/garden && git log', projects)).toBe('/Users/sam/Projects/garden');
    // A sibling that only starts the same way is not inside.
    expect(projectNamedIn('look in ~/Projects/garden-old', projects)).toBe('');
  });

  it('finds what a checkout of the project would not have', () => {
    const garden = projects[0]!.path;
    expect(pathOutsideProject('read ~/Projects/garden/README.md', garden)).toBeNull();
    expect(pathOutsideProject('read ~/Projects/garden/a then ~/list.txt', garden)).toBe('~/list.txt');
  });
});
