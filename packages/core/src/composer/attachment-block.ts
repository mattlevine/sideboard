import type { ThreadAttachment } from '../types/thread.js';

/**
 * A turn's attachments as text, for a cloud workspace
 * (docs/system/cloud-automations-prompts.md): what crossed is the content.
 * Nothing is read from the checkout, and a path is only the name the file had on
 * the Mac. Empty when there are none.
 */
export function attachmentBlock(attachments: readonly Pick<ThreadAttachment, 'name' | 'kind' | 'content' | 'path'>[]): string {
  if (attachments.length === 0) return '';
  const parts = ['---', 'Sideboard context (auto-attached):'];
  for (const att of attachments) {
    parts.push('', `## Attachment: ${att.name}`, `Kind: ${att.kind}`);
    if (att.path) parts.push(`On the person’s Mac: \`${att.path}\``);
    parts.push('', att.content);
  }
  return parts.join('\n');
}
