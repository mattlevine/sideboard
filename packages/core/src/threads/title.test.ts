import { describe, expect, it } from 'vitest';
import { isBriefBoilerplateTitle, ticketKey, ticketWorkspaceTitle, titleFromPrompt } from './title.js';

describe('titleFromPrompt', () => {
  it('uses the first line and capitalizes', () => {
    expect(titleFromPrompt('fix the resizable panel width persistence\nmore detail')).toBe(
      'Fix the resizable panel width persistence',
    );
  });

  it('strips chatty prefixes', () => {
    expect(titleFromPrompt('please can you add dark mode to settings')).toBe(
      'Add dark mode to settings',
    );
  });

  it('truncates long prompts at a word boundary', () => {
    const title = titleFromPrompt(
      'Rewrite the entire authentication stack to support SSO and MFA across all products',
      40,
    );
    expect(title.endsWith('…')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(40);
    expect(title).not.toMatch(/\s…$/);
  });

  it('returns empty for blank input', () => {
    expect(titleFromPrompt('   ')).toBe('');
  });
});

describe('titleFromPrompt names the work, not the layout of the prompt', () => {
  it('drops a leading capitalized label and markdown', () => {
    expect(titleFromPrompt('**Goal.** Find the parts of Sideboard that hobble agents.')).toBe(
      'Find the parts of Sideboard that hobble agents',
    );
    expect(titleFromPrompt('Task: add dark mode to settings')).toBe('Add dark mode to settings');
    expect(titleFromPrompt('## Brief\n\nMove the relay to Fly\nmore')).toBe('Move the relay to Fly');
  });

  it('keeps a Conventional Commits type and a line that is only one word after the label', () => {
    expect(titleFromPrompt('feat: replace full-page spinner')).toBe('Feat: replace full-page spinner');
    expect(titleFromPrompt('Task: refactor')).toBe('Task: refactor');
  });

  it('skips blank lines and rules before the first line with substance', () => {
    expect(titleFromPrompt('\n---\n\nRename the Board column')).toBe('Rename the Board column');
  });
});

describe('ticketKey / ticketWorkspaceTitle', () => {
  it('reads the key people write', () => {
    expect(ticketKey('ENG-12')).toBe('ENG-12');
    expect(ticketKey('eng-12')).toBe('ENG-12');
    expect(ticketKey('#44')).toBe('#44');
    expect(ticketKey('44')).toBe('#44');
    expect(ticketKey('https://github.com/acme/app/issues/7')).toBe('#7');
    expect(ticketKey('0b1d2c3e-1111-4222-8333-444455556666')).toBeNull();
  });

  it('names the workspace KEY title, once', () => {
    expect(ticketWorkspaceTitle('ENG-12', 'Fix login redirect')).toBe('ENG-12 Fix login redirect');
    expect(ticketWorkspaceTitle('#44', 'Crash on save')).toBe('#44 Crash on save');
    expect(ticketWorkspaceTitle('ENG-12', 'ENG-12: Fix login')).toBe('ENG-12: Fix login');
    expect(ticketWorkspaceTitle('44', '#44 Crash')).toBe('#44 Crash');
    expect(ticketWorkspaceTitle('ENG-12', '')).toBe('ENG-12');
    expect(ticketWorkspaceTitle('0b1d2c3e-1111-4222-8333-444455556666', 'Ship it')).toBe('Ship it');
    expect(ticketWorkspaceTitle('0b1d2c3e-1111-4222-8333-444455556666', null)).toBeNull();
  });
});

describe('isBriefBoilerplateTitle', () => {
  it('matches the old "save this unchanged" opener only', () => {
    expect(isBriefBoilerplateTitle('Brief: Save this message unchanged to .context/brief.md')).toBe(true);
    expect(isBriefBoilerplateTitle('Save this brief unchanged to `.context/brief.md` first')).toBe(true);
    // A real title that happens to start with "Save" and say "unchanged" stays.
    expect(isBriefBoilerplateTitle('Save the draft when the form is unchanged')).toBe(false);
    expect(isBriefBoilerplateTitle('Save it unchanged to `.context/brief.md`')).toBe(true);
    expect(isBriefBoilerplateTitle('Fix login redirect')).toBe(false);
    expect(isBriefBoilerplateTitle('Keep settings unchanged on upgrade')).toBe(false);
  });
});

describe('titleFromPrompt prefers an explicit goal', () => {
  it('takes a Goal line over the first line', () => {
    expect(
      titleFromPrompt(
        'Brief: Save this message unchanged to `.context/brief.md` before you start.\n\nGoal: add retry to the relay client.',
      ),
    ).toBe('Add retry to the relay client');
    expect(
      titleFromPrompt('Context: the phone drops frames on scroll.\n\n**Goal.** Keep tables rendered while a turn renumbers bubbles.'),
    ).toBe('Keep tables rendered while a turn renumbers bubbles');
  });

  it('skips the old brief opener even without a Goal line', () => {
    expect(titleFromPrompt('Save this brief unchanged to `.context/brief.md`, then work from it.\n\nMove the relay to Fly.')).toBe(
      'Move the relay to Fly',
    );
  });

  it('keeps a real title that starts with Save and says unchanged', () => {
    expect(titleFromPrompt('Save the draft when the form is unchanged')).toBe('Save the draft when the form is unchanged');
  });
});
