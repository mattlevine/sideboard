import type { CloudGlyph } from '../../packages/core/src/cloud/cloud-glyphs';

/**
 * What the open cloud chat says about its copy and its machine, as icons by the
 * composer (docs/system/self-hosted-cloud.md §25.3). A tap shows the sentence.
 */
export type PhoneCloudLine = { key: string; icon: CloudGlyph; label: string; text: string; needsYou?: boolean };

const note = (icon: CloudGlyph, label: string, text: string): PhoneCloudLine => ({ key: 'note', icon, label, text });

/** What a read of the chat came to, when it is not simply the chat. */
export const PHONE_CHAT_NOTE = {
  unreachable: note('off', 'Cloud host not reachable', 'Your cloud host is not reachable.'),
  onMac: note('returned', 'This chat is on your Mac now', 'This chat is on your Mac now. A message sent here goes to your Mac; connect to it to read the chat.'),
  gone: note('off', 'No longer in your cloud', 'This chat is no longer in your cloud.'),
  noCopy: note('waiting', 'No saved copy yet', 'No saved copy yet. It shows once a turn ends.'),
  older: note('waiting', 'Older messages not available', 'Older messages show while the workspace is running.'),
};

/** `stoppedAsOf`: a workspace that is stopped, as of when. */
export function phoneCloudLines(input: { saved: boolean; stoppedAsOf: string | null; macNote: string | null; note: PhoneCloudLine | null }): PhoneCloudLine[] {
  const out: PhoneCloudLine[] = [];
  if (input.saved) out.push({ key: 'saved', icon: 'kept', label: 'Saved on this phone', text: 'Saved on this phone.' });
  if (input.stoppedAsOf) out.push({ key: 'stopped', icon: 'paused', label: 'Workspace stopped', text: `Workspace stopped. As of ${input.stoppedAsOf}.` });
  if (input.macNote) out.push({ key: 'mac', icon: 'waiting', label: 'Was working on your Mac', text: input.macNote });
  if (input.note) out.push(input.note);
  return out;
}

/**
 * How tall an opened icon, and a message inside it, may be on a screen this
 * tall: the message and the buttons under it fit the panel, the composer stays
 * on screen, and anything longer scrolls.
 */
export const phonePanelHeights = (screen: number) => ({ panel: Math.round(screen * 0.32), message: Math.round(screen * 0.1) });
