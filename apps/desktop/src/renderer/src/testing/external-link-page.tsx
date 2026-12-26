/**
 * The page script for the Electron tests of the confirm dialog: the artifact
 * pane's link handling, a card's chat messages and the real dialog, around the
 * test's own iframe.
 */
import { createRoot } from 'react-dom/client';
import { FrameConfirmDialog } from '../components/FrameConfirmDialog';
import { cardWasClicked, requestArtifactLink, requestChatMessage } from '../lib/frame-confirm';

const asked: string[] = [];
const opened: string[] = [];
const sent: string[] = [];
const pane = document.getElementById('pane')!;

Object.assign(window, {
  asked,
  opened,
  sent,
  sideboard: { openExternal: async (url: string) => void opened.push(url) },
});
window.addEventListener('message', (event) => {
  // What `McpAppFrame` does with a card's chat message.
  const frame = pane.querySelector('iframe')!;
  if (event.data?.type === 'card-message' && event.source === frame.contentWindow) {
    asked.push(event.data.text);
    if (cardWasClicked(event, frame)) {
      void requestChatMessage(event.data.text, 'The app card', frame, (text) => sent.push(text));
    }
    return;
  }
  if (event.data?.type !== 'sideboard-artifact-open-external') return;
  asked.push(event.data.url);
  requestArtifactLink(event.source, event.data.url, pane);
});
createRoot(document.getElementById('dialog')!).render(<FrameConfirmDialog />);
