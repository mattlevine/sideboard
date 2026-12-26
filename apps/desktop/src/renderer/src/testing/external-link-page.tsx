/**
 * The page script for external-link-confirm.electron.test.ts: the artifact
 * pane's link handling and the real dialog, around the test's own iframe.
 */
import { createRoot } from 'react-dom/client';
import { ExternalLinkDialog } from '../components/ExternalLinkDialog';
import { requestArtifactLink } from '../lib/external-link-confirm';

const asked: string[] = [];
const opened: string[] = [];
const pane = document.getElementById('pane')!;

Object.assign(window, {
  asked,
  opened,
  sideboard: { openExternal: async (url: string) => void opened.push(url) },
});
window.addEventListener('message', (event) => {
  if (event.data?.type !== 'sideboard-artifact-open-external') return;
  asked.push(event.data.url);
  requestArtifactLink(event.source, event.data.url, pane);
});
createRoot(document.getElementById('dialog')!).render(<ExternalLinkDialog />);
