import { describe, expect, it } from 'vitest';
import { userTextToMarkdown } from './user-message-text';

describe('userTextToMarkdown', () => {
  it('turns single newlines into hard breaks and leaves paragraph breaks alone', () => {
    expect(userTextToMarkdown('one\ntwo\n\nthree')).toBe('one  \ntwo\n\nthree');
  });

  it('leaves a fenced block byte-for-byte, so a copied `\\` continuation still works', () => {
    const cmd = 'pnpm --filter @sideboard-ai/desktop \\\n  run test \\\n  -- --run';
    const text = `Run this:\nfrom the repo root\n\n\`\`\`sh\n${cmd}\n\`\`\`\nthen\nreport back`;
    expect(userTextToMarkdown(text)).toBe(`Run this:  \nfrom the repo root\n\n\`\`\`sh\n${cmd}\n\`\`\`\nthen  \nreport back`);
  });

  it('handles ~~~ fences, and a shorter or different marker does not close a fence', () => {
    const text = '~~~~\na\n~~~\n```\nb\n~~~~\nafter\nend';
    expect(userTextToMarkdown(text)).toBe('~~~~\na\n~~~\n```\nb\n~~~~\nafter  \nend');
  });

  it('keeps an unclosed fence untouched to the end', () => {
    expect(userTextToMarkdown('```\nx \\\ny')).toBe('```\nx \\\ny');
  });
});
