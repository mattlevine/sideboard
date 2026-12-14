import { memo, useMemo, type ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { markdownUrlTransform } from '../lib/thread-link';

const remarkPlugins = [remarkGfm];

/**
 * Elements InlineMarkdown keeps. Everything else (headings, tables, quotes,
 * images, rules) is unwrapped to its text, so an ask's label stays a label.
 */
const ALLOWED = ['p', 'strong', 'em', 'del', 'code', 'a', 'br', 'ul', 'ol', 'li', 'pre'];

function isSafeExternalUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/**
 * Chat markdown for short text that lives inside phrasing content (a button,
 * a one-line brief, a header): bold, italics, strikethrough, code spans,
 * links, and lists, rendered as spans so it is valid inside a `<button>`.
 *
 * `links="text"` draws a link in link color without making it clickable, for
 * text inside a control (an ask option) whose click must stay the control's.
 * `links="open"` opens http(s) and mailto links in the system browser.
 */
function InlineMarkdownInner({
  text,
  className,
  links = 'open',
  flat = false,
}: {
  text: string;
  className?: string;
  links?: 'open' | 'text';
  /** One flowing line: paragraphs and list items run inline (a transcript brief). */
  flat?: boolean;
}) {
  const components = useMemo((): ComponentProps<typeof ReactMarkdown>['components'] => {
    return {
      p: ({ children }) => <span className="md-inline-p">{children}</span>,
      ul: ({ children }) => <span className="md-inline-list">{children}</span>,
      ol: ({ children, start }) => (
        <span className="md-inline-list md-inline-ol" style={start && start !== 1 ? { counterReset: `md-inline-ol ${start - 1}` } : undefined}>
          {children}
        </span>
      ),
      li: ({ children }) => <span className="md-inline-li">{children}</span>,
      // A fence inside a label is still code; draw it as a code span.
      pre: ({ children }) => <>{children}</>,
      code: ({ children }) => <code>{children}</code>,
      a({ href, children }) {
        const url = typeof href === 'string' ? href : '';
        if (links === 'text' || !isSafeExternalUrl(url)) {
          return (
            <span className="md-inline-link" title={url || undefined}>
              {children}
            </span>
          );
        }
        return (
          <a
            href={url}
            target="_blank"
            rel="noreferrer noopener"
            title="Open in browser"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              void window.sideboard.openExternal(url);
            }}
          >
            {children}
          </a>
        );
      },
    };
  }, [links]);

  return (
    <span className={['md-inline', flat ? 'md-inline-flat' : '', className ?? ''].filter(Boolean).join(' ')}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={markdownUrlTransform}
        allowedElements={ALLOWED}
        unwrapDisallowed
        components={components}
      >
        {text}
      </ReactMarkdown>
    </span>
  );
}

export const InlineMarkdown = memo(InlineMarkdownInner);
