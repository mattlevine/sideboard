/** What the phone's viewer shows, and how a Mac reply becomes it. No React Native here, so tests can run it. */

export type PhoneViewerModel =
  | { status: 'loading'; title: string }
  | { status: 'error'; title: string; message: string }
  | {
      status: 'file';
      title: string;
      path: string;
      /** The path this phone asked for, when the Mac says: its tab is named by it. */
      requestedPath?: string;
      content: string;
      encoding: 'utf8' | 'base64';
      binary?: boolean;
      directory?: boolean;
      truncated?: boolean;
      mime?: string;
      startLine?: number;
      endLine?: number;
      /** Unified patch from Changes, drawn like the desktop diff. */
      diff?: boolean;
    }
  | {
      status: 'artifact';
      title: string;
      kind: 'html' | 'svg' | 'markdown' | 'react' | 'text';
      content: string;
      truncated?: boolean;
    };

export type PhoneViewerDecision = { handled: false } | { handled: true; viewer: PhoneViewerModel | null };

function textField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** File and artifact replies become a phone viewer. Other control messages are left alone. */
export function viewerFromPhoneReply(
  control: object,
  current: PhoneViewerModel | null,
  openingFile: boolean,
  activeChatId: string | null,
): PhoneViewerDecision {
  const record = control as Record<string, unknown>;
  const op = typeof record.op === 'string' ? record.op : '';
  const chatId = textField(record.chatId);
  const otherChat = Boolean(chatId && activeChatId && chatId !== activeChatId);
  if (op === 'file' || op === 'artifact') {
    if (otherChat) return { handled: false };
    const content = textField(record.content);
    if (content == null) return { handled: false };
    if (op === 'file') {
      const path = textField(record.path);
      if (!path) return { handled: false };
      return {
        handled: true,
        viewer: {
          status: 'file',
          title: path,
          path,
          requestedPath: textField(record.requested),
          content,
          encoding: record.encoding === 'base64' ? 'base64' : 'utf8',
          binary: record.binary === true ? true : undefined,
          directory: record.directory === true ? true : undefined,
          truncated: record.truncated === true ? true : undefined,
          mime: textField(record.mime),
          startLine: typeof record.startLine === 'number' ? record.startLine : undefined,
          endLine: typeof record.endLine === 'number' ? record.endLine : undefined,
          diff: record.view === 'diff' ? true : undefined,
        },
      };
    }
    const title = textField(record.title);
    if (!title) return { handled: false };
    const kind = record.kind;
    return {
      handled: true,
      viewer: {
        status: 'artifact',
        title,
        kind: kind === 'html' || kind === 'svg' || kind === 'markdown' || kind === 'react' ? kind : 'text',
        content,
        truncated: record.truncated === true ? true : undefined,
      },
    };
  }
  if (op === 'error' && openingFile && !otherChat && current?.status === 'loading') {
    const raw = textField(record.message) || '';
    const forOpen =
      raw === 'invalid phone command' ||
      raw === 'That agent is not on this Mac.' ||
      raw.startsWith('That file ') ||
      raw.startsWith('That artifact ');
    if (!forOpen) return { handled: false };
    const message =
      raw === 'invalid phone command'
        ? 'This Mac’s Sideboard app can’t open that on the phone yet. Update Sideboard on the Mac.'
        : raw || 'Could not open that.';
    return { handled: true, viewer: { status: 'error', title: current.title, message } };
  }
  return { handled: false };
}
