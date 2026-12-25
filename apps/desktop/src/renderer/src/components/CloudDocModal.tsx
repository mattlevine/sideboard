import { useEffect } from 'react';
import { docMarkdown, staticDocPage, type CloudDoc } from '@sideboard/cloud-docs';
import { MarkdownMessage } from './MarkdownMessage';
import { FilesPane } from './schema/FilesPane';

/**
 * A document a cloud chat presented (docs/system/self-hosted-cloud.md §26.1).
 * The cloud wrote it, so nothing in it runs: HTML and SVG in a frame with no
 * script and no network, everything else as markdown. A files request opens the
 * Files pane itself, on the person's own storage, at the folder asked for.
 */
export function CloudDocModal({ doc, onClose }: { doc: CloudDoc; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal cloud-doc" role="dialog" aria-label={doc.title} onClick={(e) => e.stopPropagation()}>
        <div className="cloud-doc-head">
          <h3>{doc.title}</h3>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
        {doc.files ? (
          <div className="cloud-doc-files">
            <FilesPane embedded content={{ kind: 'files', id: `cloud-${doc.id}`, title: doc.title, source: 'tool', ...doc.files }} onClose={onClose} />
          </div>
        ) : doc.type === 'html' || doc.type === 'svg' ? (
          <iframe className="cloud-doc-frame" title={doc.title} sandbox="" srcDoc={staticDocPage(doc.content)} />
        ) : (
          <MarkdownMessage className="md" text={docMarkdown(doc)} />
        )}
      </div>
    </div>
  );
}
