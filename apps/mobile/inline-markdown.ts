/**
 * Short chat markdown (an ask's header, question, option label, or
 * description) as flat styled runs, so it renders inside one `<Text>` and
 * keeps `numberOfLines`. Bold, italics, strikethrough, code spans, and links
 * keep their style; a bullet line becomes "• ". Everything else is its text.
 */
export type InlineRun = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
};

/** The markdown-it inline token shape this file reads. */
export type InlineToken = {
  type: string;
  content: string;
  attrGet?: (name: string) => string | null;
  children?: InlineToken[] | null;
};

/** "- a" / "* a" / "+ a" lines read as a list; markdown-it's inline pass would leave the marker. */
export function bulletLines(source: string): string {
  return source.replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ');
}

export function inlineRuns(tokens: readonly InlineToken[]): InlineRun[] {
  const runs: InlineRun[] = [];
  let bold = 0;
  let italic = 0;
  let strike = 0;
  const hrefs: string[] = [];
  const push = (text: string, code = false) => {
    if (!text) return;
    const run: InlineRun = { text };
    if (bold) run.bold = true;
    if (italic) run.italic = true;
    if (strike) run.strike = true;
    if (code) run.code = true;
    const href = hrefs[hrefs.length - 1];
    if (href) run.href = href;
    const last = runs[runs.length - 1];
    if (
      last &&
      !code &&
      !last.code &&
      last.bold === run.bold &&
      last.italic === run.italic &&
      last.strike === run.strike &&
      last.href === run.href
    ) {
      last.text += text;
      return;
    }
    runs.push(run);
  };
  for (const token of tokens) {
    switch (token.type) {
      case 'strong_open':
        bold += 1;
        break;
      case 'strong_close':
        bold = Math.max(0, bold - 1);
        break;
      case 'em_open':
        italic += 1;
        break;
      case 'em_close':
        italic = Math.max(0, italic - 1);
        break;
      case 's_open':
        strike += 1;
        break;
      case 's_close':
        strike = Math.max(0, strike - 1);
        break;
      case 'link_open':
        hrefs.push(token.attrGet?.('href') ?? '');
        break;
      case 'link_close':
        hrefs.pop();
        break;
      case 'code_inline':
        push(token.content, true);
        break;
      case 'softbreak':
      case 'hardbreak':
        push('\n');
        break;
      case 'image':
        push(token.children?.map((child) => child.content).join('') || token.content);
        break;
      default:
        push(token.content);
    }
  }
  return runs;
}

/** Parse `source` with the phone chat parser's inline pass. */
export function parseInlineRuns(
  parser: { parseInline: (src: string, env: object) => InlineToken[] },
  source: string,
): InlineRun[] {
  const blocks = parser.parseInline(bulletLines(source), {});
  return inlineRuns(blocks.flatMap((block) => block.children ?? []));
}
