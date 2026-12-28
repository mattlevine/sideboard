import type { ChatAttention } from '../lib/home-board';

/**
 * "Cloud" on the one agent, only while the cloud is doing its work or waiting
 * on the person (docs/system/attention.md). Never a second entry.
 */
export function CloudMark({ state }: { state: Pick<ChatAttention, 'attention' | 'cloud'> }) {
  if (!state.cloud) return null;
  const title = state.attention === 'needs_input' ? 'Your cloud is waiting on you' : 'Your cloud is working on this';
  return (
    <span className="board-badge cloud-mark" title={title}>
      Cloud
    </span>
  );
}
