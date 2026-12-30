import { useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import WebView from 'react-native-webview';
import { phoneDocumentHtml } from './phone-display';
import { highlightCode } from './code-highlight';
import { languageFromPath } from './code-language';
import type { FilePathLink } from './file-link';
import { PhoneDiffView } from './phone-diff-view';
import { scrollOffsetForLine, selectableFileText, type PhoneCodeSelection } from './phone-code-ref';
import { PhoneFileSelect } from './phone-file-select';
import { MarkdownText } from './markdown';
import type { PhoneViewerModel } from './phone-viewer-reply';
import { palette } from './styles';

export { viewerFromPhoneReply, type PhoneViewerDecision, type PhoneViewerModel } from './phone-viewer-reply';

function FileText({
  content,
  language,
  startLine,
  endLine,
}: {
  content: string;
  language: string;
  startLine?: number;
  endLine?: number;
}) {
  const lines = useMemo(() => content.split('\n'), [content]);
  const end = endLine ?? startLine;
  const marked = startLine != null && end != null && lines.length <= 2500;
  const whole = useMemo(
    () => (marked ? null : content ? highlightCode(content, language, 'file') : ' '),
    [marked, content, language],
  );
  const scrollRef = useRef<ScrollView>(null);
  const revealed = useRef('');
  const token = `${startLine ?? ''}:${content.length}`;
  const reveal = () => {
    if (revealed.current === token) return;
    revealed.current = token;
    scrollRef.current?.scrollTo({ y: scrollOffsetForLine(startLine), animated: false });
  };
  const paintedLines = useMemo(() => {
    if (!marked || startLine == null || end == null) return null;
    const from = startLine;
    const to = end;
    return lines.map((line, index) => {
      const n = index + 1;
      return {
        n,
        on: n >= from && n <= to,
        text: line.length ? highlightCode(line, language, `L${n}`) : ' ',
      };
    });
  }, [marked, lines, language, startLine, end]);
  if (!paintedLines) {
    return (
      <ScrollView ref={scrollRef} contentContainerStyle={styles.pad} onContentSizeChange={reveal}>
        <Text selectable style={styles.code}>
          {whole}
        </Text>
      </ScrollView>
    );
  }
  return (
    <ScrollView ref={scrollRef} contentContainerStyle={styles.pad} onContentSizeChange={reveal}>
      {paintedLines.map((line) => (
        <Text key={line.n} selectable style={[styles.code, line.on && styles.mark]}>
          {line.text}
        </Text>
      ))}
    </ScrollView>
  );
}

function fileLanguage(viewer: PhoneViewerModel): string {
  if (viewer.status === 'file') {
    if (viewer.binary || viewer.directory || viewer.encoding !== 'utf8') return '';
    return languageFromPath(viewer.path);
  }
  if (viewer.status !== 'artifact') return '';
  if (viewer.kind === 'react') return 'tsx';
  if (viewer.kind === 'text') return languageFromPath(viewer.title);
  return '';
}

function DirectoryList({
  path,
  content,
  onOpenPath,
}: {
  path: string;
  content: string;
  onOpenPath: (link: FilePathLink) => void;
}) {
  const names = content.split('\n').filter(Boolean);
  if (names.length === 0) {
    return <Text style={styles.note}>Empty folder</Text>;
  }
  return (
    <ScrollView contentContainerStyle={styles.pad}>
      {names.map((name) => {
        const more = name.startsWith('…');
        return (
          <Pressable
            key={name}
            disabled={more}
            onPress={() => onOpenPath({ path: `${path}/${name.replace(/\/+$/, '')}` })}
          >
            <Text style={[styles.code, !more && styles.dirRow]}>{name}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** Keep the WebView source object stable so a parent re-render does not reload the document. */
function ViewerWeb({ html }: { html: string }) {
  const source = useMemo(() => ({ html }), [html]);
  return <WebView originWhitelist={['*']} source={source} style={styles.web} />;
}

function ViewerBody({
  viewer,
  onOpenPath,
  chatId,
  onLocalImage,
}: {
  viewer: PhoneViewerModel;
  onOpenPath: (link: FilePathLink) => void;
  chatId?: string;
  onLocalImage?: (src: string) => void;
}) {
  if (viewer.status === 'loading') {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={palette.accent} />
        <Text style={styles.note}>Opening…</Text>
      </View>
    );
  }
  if (viewer.status === 'error') {
    return (
      <View style={styles.center}>
        <Text style={styles.error}>{viewer.message}</Text>
      </View>
    );
  }
  if (viewer.status === 'artifact' && (viewer.kind === 'html' || viewer.kind === 'svg')) {
    return <ViewerWeb html={phoneDocumentHtml(viewer.kind, viewer.content)} />;
  }
  if (viewer.status === 'artifact' && viewer.kind === 'markdown') {
    return (
      <ScrollView contentContainerStyle={styles.pad}>
        <MarkdownText
          text={viewer.content}
          chatId={chatId}
          onFileLink={onOpenPath}
          onLocalImage={onLocalImage}
        />
      </ScrollView>
    );
  }
  if (viewer.status === 'file' && viewer.diff) {
    return <PhoneDiffView patch={viewer.content} language={languageFromPath(viewer.path)} />;
  }
  if (viewer.status === 'file' && viewer.directory) {
    return <DirectoryList path={viewer.path} content={viewer.content} onOpenPath={onOpenPath} />;
  }
  if (viewer.status === 'file' && viewer.mime === 'image/svg+xml') {
    return <ViewerWeb html={phoneDocumentHtml('svg', viewer.content)} />;
  }
  if (
    viewer.status === 'file' &&
    viewer.encoding === 'base64' &&
    viewer.mime?.startsWith('image/') &&
    viewer.content.startsWith('data:')
  ) {
    return <Image source={{ uri: viewer.content }} style={styles.image} resizeMode="contain" />;
  }
  return (
    <FileText
      content={viewer.content}
      language={fileLanguage(viewer)}
      startLine={viewer.status === 'file' ? viewer.startLine : undefined}
      endLine={viewer.status === 'file' ? viewer.endLine : undefined}
    />
  );
}

/** Full-screen file or artifact. The Mac sends the body; this phone draws it. */
export function PhoneViewer({
  viewer,
  onClose,
  onOpenPath,
  onAddCodeRef,
  chatId,
  onLocalImage,
  inline = false,
}: {
  viewer: PhoneViewerModel | null;
  onClose: () => void;
  onOpenPath: (link: FilePathLink) => void;
  /** Select text and add a code reference to the chat composer. */
  onAddCodeRef?: (ref: PhoneCodeSelection) => void;
  /** Worktree chat so markdown artifact images can load from the Mac. */
  chatId?: string;
  onLocalImage?: (src: string) => void;
  /** Under the open-files row. Chat stays on the row above. */
  inline?: boolean;
}) {
  const fileSource = viewer?.status === 'file' && !viewer.diff ? selectableFileText(viewer) : null;
  const language = viewer?.status === 'file' ? fileLanguage(viewer) : '';
  const truncated =
    viewer && viewer.status !== 'loading' && viewer.status !== 'error' && viewer.truncated
      ? viewer.status === 'artifact'
        ? 'Showing the start of this document.'
        : 'Showing the start. The rest stayed on the Mac.'
      : null;
  const body = (
    <View style={styles.screen}>
      {inline ? null : (
        // Inline, the open-files row above already shows the title and its ×.
        <View style={styles.chrome}>
          <Pressable onPress={onClose} hitSlop={8}>
            <Text style={styles.link}>Close</Text>
          </Pressable>
          <Text style={styles.title} numberOfLines={1}>
            {viewer?.title ?? ''}
          </Text>
        </View>
      )}
      {viewer?.status === 'artifact' && viewer.kind === 'react' ? <Text style={styles.caption}>React source</Text> : null}
      {truncated ? <Text style={styles.caption}>{truncated}</Text> : null}
      {fileSource && onAddCodeRef ? (
        <PhoneFileSelect
          key={`${fileSource.path}:${viewer?.status === 'file' ? (viewer.startLine ?? '') : ''}:${viewer?.status === 'file' ? (viewer.endLine ?? '') : ''}`}
          content={fileSource.content}
          language={language}
          startLine={viewer?.status === 'file' ? viewer.startLine : undefined}
          endLine={viewer?.status === 'file' ? viewer.endLine : undefined}
          onAdd={(range) => onAddCodeRef({ path: fileSource.path, ...range })}
        />
      ) : viewer?.status === 'file' && viewer.diff ? (
        <PhoneDiffView
          key={`diff:${viewer.path}`}
          patch={viewer.content}
          language={language}
          onAdd={onAddCodeRef ? (range) => onAddCodeRef({ path: viewer.path, ...range }) : undefined}
        />
      ) : viewer ? (
        <ViewerBody
          viewer={viewer}
          onOpenPath={onOpenPath}
          chatId={chatId}
          onLocalImage={onLocalImage}
        />
      ) : null}
    </View>
  );
  if (inline) return body;
  return (
    <Modal visible={viewer != null} animationType="slide" onRequestClose={onClose} presentationStyle="fullScreen">
      <SafeAreaView style={styles.screen}>{body}</SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg },
  chrome: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: palette.border,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  link: { color: palette.accent, fontSize: 14, fontWeight: '600' },
  title: { flex: 1, color: palette.text, fontSize: 15, fontWeight: '600' },
  caption: { color: palette.muted, fontSize: 12, paddingHorizontal: 16, paddingTop: 8 },
  pad: { padding: 16, paddingBottom: 32 },
  code: {
    color: palette.text,
    fontSize: 13,
    lineHeight: 20,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
  },
  mark: { backgroundColor: palette.accentSoft },
  dirRow: { paddingVertical: 6 },
  note: { color: palette.muted, fontSize: 14, marginTop: 12 },
  error: { color: palette.err, fontSize: 15, lineHeight: 22, textAlign: 'center', paddingHorizontal: 24 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  web: { flex: 1, backgroundColor: palette.elevated },
  image: { flex: 1, backgroundColor: palette.elevated },
});
