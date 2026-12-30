import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Image, Linking, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import Markdown, { hasParents, type RenderRules } from 'react-native-markdown-display';
import { parseChatLink } from './chat-link';
import { markdownBlockRules } from './markdown-blocks';
import { preparePhoneMarkdown } from './prepare-markdown';
import { chatMarkdown } from './chat-markdown';
import { chatSearchQuery, highlightSegments } from './chat-search';
import { highlightCode } from './code-highlight';
import { fenceLanguage } from './code-language';
import {
  parseFilePathLink,
  parseSideboardArtifactLink,
  parseSideboardFileLink,
  type FilePathLink,
} from './file-link';
import { useMacImage } from './media-cache';
import { holdStartsSelect } from './markdown-table';
import { toolImageAutoLoads } from './transcript';
import { MermaidView } from './mermaid-view';
import {
  agentMarkdown,
  askMarkdown,
  fenceChrome,
  fileChip,
  imageFrame,
  imageFrameSmall,
  imageFull,
  imageScrim,
  imageThumb,
  imageThumbSmall,
  imageWait,
  toolImageLoad,
  toolImageRow,
  userMarkdown,
} from './markdown-styles';

/** Shimmer label. Empty while the answer itself is the live signal. */
export function streamVerb(activity: string | undefined, hasText: boolean): string {
  const trimmed = (activity ?? '').trim();
  const quiet = !trimmed || trimmed === 'Working…' || trimmed === 'Writing reply…';
  if (!hasText) return quiet ? 'Thinking' : trimmed;
  return quiet ? '' : trimmed;
}

function isWebUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://') || url.startsWith('mailto:');
}

function isRemoteImage(src: string): boolean {
  return src.startsWith('https://') || src.startsWith('http://') || src.startsWith('data:image/');
}

export type ArtifactLink = { title: string; hint?: string };

function FileChip({
  link,
  onPress,
  children,
}: {
  link: FilePathLink;
  onPress?: (link: FilePathLink) => void;
  children: ReactNode;
}) {
  return (
    <Text style={fileChip} onPress={() => onPress?.(link)}>
      {children}
    </Text>
  );
}

function ArtifactChip({
  title,
  hint,
  onPress,
  children,
}: {
  title: string;
  hint?: string;
  onPress?: (artifact: ArtifactLink) => void;
  children: ReactNode;
}) {
  const artifact = hint ? { title, hint } : { title };
  return (
    <Text style={fileChip} onPress={() => onPress?.(artifact)}>
      {children}
    </Text>
  );
}

function ChatImage({
  chatId,
  src,
  alt,
  onFile,
  onRequest,
}: {
  chatId: string;
  src: string;
  alt: string;
  onFile?: (link: FilePathLink) => void;
  onRequest?: (src: string) => void;
}) {
  const remote = isRemoteImage(src);
  const { url, stalled } = useMacImage(chatId, remote ? undefined : src, true, onRequest);
  // Stalled (no answer, or the link dropped): the file chip, like an image that could not be shown.
  const local = stalled ? null : url;
  const uri = remote ? src : local;
  if (!remote && local === undefined) {
    return <Text style={imageWait}>{alt.trim() || 'Image'}</Text>;
  }
  if (!uri) {
    const link = parseSideboardFileLink(src) ?? parseFilePathLink(src) ?? { path: src };
    const name = link.path.split('/').pop() || link.path;
    return (
      <Text style={fileChip} onPress={() => onFile?.(link)}>
        {alt.trim() || name}
      </Text>
    );
  }
  return <ImageThumb uri={uri} alt={alt} />;
}

/** Thumbnail that expands to full screen on tap. `small` is the Needs you row size. */
function ImageThumb({ uri, alt, small = false }: { uri: string; alt: string; small?: boolean }) {
  const [open, setOpen] = useState(false);
  const imageSource = useMemo(() => ({ uri }), [uri]);
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={small ? imageFrameSmall : imageFrame}
        accessibilityRole="imagebutton"
        accessibilityLabel={alt || 'Image'}
        accessibilityHint="Opens full size"
      >
        <Image source={imageSource} style={small ? imageThumbSmall : imageThumb} resizeMode="contain" accessibilityLabel={alt || 'Image'} />
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={imageScrim} onPress={() => setOpen(false)} accessibilityLabel="Close image">
          <Image source={imageSource} style={imageFull} resizeMode="contain" />
        </Pressable>
      </Modal>
    </>
  );
}

export function ToolImage({
  chatId,
  path,
  autoLoad,
  onRequest,
  small = false,
}: {
  chatId: string;
  path: string;
  autoLoad: boolean;
  onRequest?: (src: string) => void;
  small?: boolean;
}) {
  const [asked, setAsked] = useState(autoLoad);
  const { url, missing, stalled, retry } = useMacImage(chatId, path, asked, onRequest);
  const name = path.split('/').pop() || path;
  if (url) return <ImageThumb uri={url} alt={name} small={small} />;
  if (url === null) {
    return <Text style={imageWait}>{missing ? 'Image no longer on this Mac' : `${name} could not be shown`}</Text>;
  }
  if (asked && !stalled) return <Text style={imageWait}>Loading {name}…</Text>;
  return (
    <Pressable
      onPress={() => (asked ? retry() : setAsked(true))}
      style={toolImageLoad}
      accessibilityRole="button"
      accessibilityLabel={`Show ${name}`}
    >
      <Text style={toolImageRow} numberOfLines={1}>
        Show {name}
      </Text>
    </Pressable>
  );
}

/**
 * Images a tool read or wrote that turn (a screenshot), under the reply.
 * Each is fetched end-to-end encrypted over `media`, only once `autoLoad` (last image) or a tap asks for it.
 */
export function ToolImages({
  chatId,
  paths,
  autoLoad,
  onRequest,
}: {
  chatId: string;
  paths: string[] | undefined;
  /**
   * Load without a tap. App sets this for the newest turns only, not the whole transcript,
   * and only the turn's last image loads; the rest wait behind "Show {name}".
   */
  autoLoad: boolean;
  onRequest?: (src: string) => void;
}) {
  if (!chatId || !paths?.length) return null;
  return (
    <View>
      {paths.map((path) => (
        <ToolImage
          key={path}
          chatId={chatId}
          path={path}
          autoLoad={autoLoad && toolImageAutoLoads(paths, path)}
          onRequest={onRequest}
        />
      ))}
    </View>
  );
}

type FindPaint = { query: string; currentLocal: number; occur: { n: number } };

const findHit = { backgroundColor: '#7a5f14', color: '#fff6cc' };
const findCurrent = { backgroundColor: '#e6c200', color: '#1a1a1a' };

function paintFind(content: string, paint: FindPaint, key: string) {
  if (!chatSearchQuery(paint.query)) return content;
  const parts = highlightSegments(content, paint.query);
  if (parts.every((part) => !part.match)) return content;
  return parts.map((part, index) => {
    if (!part.match) return part.text;
    const local = paint.occur.n++;
    return (
      <Text key={`${key}-${index}`} style={local === paint.currentLocal ? findCurrent : findHit}>
        {part.text}
      </Text>
    );
  });
}

function markdownRules(
  streaming: boolean,
  chatId: string,
  onFileLink: (link: FilePathLink) => void,
  onLocalImage: (src: string) => void,
  onArtifact: (artifact: ArtifactLink) => void,
  onLongPress: () => void,
  findPaint: FindPaint,
  remoteImages: boolean,
  diagrams: boolean,
): RenderRules {
  return {
    ...markdownBlockRules(),
    fence: (node) => {
      const info = (node as { sourceInfo?: string }).sourceInfo;
      const language = fenceLanguage(info);
      const content = String(node.content ?? '').replace(/\n$/, '');
      if (language === 'sb-artifact') {
        const [titleLine, hintLine] = content.split('\n');
        const title = titleLine?.trim() || 'Artifact';
        const hint = hintLine?.trim();
        return (
          <ArtifactChip key={node.key} title={title} hint={hint} onPress={onArtifact}>
            {paintFind(title, findPaint, String(node.key))}
          </ArtifactChip>
        );
      }
      const file = parseFilePathLink(language);
      if (file) {
        return (
          <FileChip key={node.key} link={file} onPress={onFileLink}>
            {paintFind(file.path, findPaint, String(node.key))}
          </FileChip>
        );
      }
      if (language === 'mermaid' && diagrams) {
        if (streaming) {
          const preview = content.length > 100 ? `${content.slice(0, 100)}…` : content;
          return (
            <View key={node.key} style={fenceChrome.mermaidWait}>
              <Text style={fenceChrome.mermaidLabel}>Generating diagram…</Text>
              <Text style={fenceChrome.mermaidSource} numberOfLines={4}>
                {preview}
              </Text>
            </View>
          );
        }
        return <MermaidView key={node.key} chart={content} />;
      }
      const painted = paintFind(content, findPaint, String(node.key));
      return (
        <ScrollView
          key={node.key}
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          style={fenceChrome.scroll}
          contentContainerStyle={fenceChrome.scrollContent}
        >
          <Text style={fenceChrome.code}>
            {painted === content ? highlightCode(content, language, String(node.key)) : painted}
          </Text>
        </ScrollView>
      );
    },
    code_block: (node, _children, _parent, styles) => {
      const content = String(node.content ?? '').replace(/\n$/, '');
      return (
        <Text key={node.key} style={styles.code_block}>
          {paintFind(content, findPaint, String(node.key))}
        </Text>
      );
    },
    code_inline: (node, children, _parent, styles) => {
      const raw = String(node.content ?? '');
      const file = parseFilePathLink(raw);
      if (file) {
        return (
          <FileChip key={node.key} link={file} onPress={onFileLink}>
            {paintFind(raw, findPaint, String(node.key))}
          </FileChip>
        );
      }
      return (
        <Text key={node.key} style={styles.code_inline}>
          {raw ? paintFind(raw, findPaint, String(node.key)) : children}
        </Text>
      );
    },
    text: (node, _children, parent, styles, inheritedStyles = {}) => (
      <Text
        key={node.key}
        style={[
          inheritedStyles,
          styles.text,
          // Link color last, so body and textgroup color do not cover it.
          hasParents(parent, 'link') || hasParents(parent, 'blocklink') ? styles.link : null,
        ]}
      >
        {paintFind(String(node.content ?? ''), findPaint, String(node.key))}
      </Text>
    ),
    textgroup: (node, children, parent, styles) => (
      <Text key={node.key} style={styles.textgroup} onLongPress={holdStartsSelect(parent) ? onLongPress : undefined}>
        {children}
      </Text>
    ),
    link: (node, children, parent, styles, pressLink) => {
      const href = typeof node.attributes?.href === 'string' ? node.attributes.href : '';
      return (
        <Text
          key={node.key}
          style={styles.link}
          onPress={() => {
            if (pressLink?.(href)) void Linking.openURL(href);
          }}
          onLongPress={holdStartsSelect(parent) ? onLongPress : undefined}
        >
          {children}
        </Text>
      );
    },
    image: (node) => {
      const src = typeof node.attributes?.src === 'string' ? node.attributes.src : '';
      const alt = typeof node.attributes?.alt === 'string' ? node.attributes.alt : '';
      if (!src) return null;
      if (!remoteImages && /^\s*(https?:)?\/\//i.test(src)) {
        return (
          <Text key={node.key} style={imageWait}>
            [Remote image not loaded{alt ? `: ${alt}` : ''}]
          </Text>
        );
      }
      return (
        <ChatImage
          key={node.key}
          chatId={chatId}
          src={src}
          alt={alt}
          onFile={onFileLink}
          onRequest={onLocalImage}
        />
      );
    },
  };
}

export function MarkdownText({
  text: source,
  tone = 'agent',
  streaming = false,
  chatId = '',
  remoteImages = true,
  diagrams = true,
  onChatLink,
  onFileLink,
  onLocalImage,
  onArtifact,
  onLongPress,
  findQuery = '',
  findLocal = -1,
}: {
  text: string;
  tone?: 'agent' | 'user' | 'ask';
  /** Live reply: mermaid stays a preview until the fence is finished, same as desktop. */
  streaming?: boolean;
  /** Worktree images are cached per chat, not by path alone. */
  chatId?: string;
  /** A cloud document passes false: fetching an image tells its host who opened it. */
  remoteImages?: boolean;
  /** A cloud document passes false: a diagram can load what it names, so it is shown as source. */
  diagrams?: boolean;
  onChatLink?: (chatId: string) => void;
  /** Backtick paths and workspace images open on this phone. */
  onFileLink?: (link: FilePathLink) => void;
  /** Ask the Mac for a worktree image that is not already an https URL. */
  onLocalImage?: (src: string) => void;
  /** Document artifacts open on this phone, the same way file paths do. */
  onArtifact?: (artifact: ArtifactLink) => void;
  /** Long-press the bubble to select text, including a press that starts on a link. */
  onLongPress?: () => void;
  /** Open find query. Empty leaves the prose unhighlighted. */
  findQuery?: string;
  /** Occurrence inside this bubble that is the current hit, or -1. */
  findLocal?: number;
}) {
  const onChatLinkRef = useRef(onChatLink);
  onChatLinkRef.current = onChatLink;
  const onFileLinkRef = useRef(onFileLink);
  onFileLinkRef.current = onFileLink;
  // Some screens (a cloud copy of a chat, a document) have no file viewer: say so.
  const openFile = useCallback((link: FilePathLink) => {
    if (onFileLinkRef.current) onFileLinkRef.current(link);
    else Alert.alert('Can’t open this file here', 'Open it on your Mac.');
  }, []);
  const onLocalImageRef = useRef(onLocalImage);
  onLocalImageRef.current = onLocalImage;
  const onArtifactRef = useRef(onArtifact);
  onArtifactRef.current = onArtifact;
  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;
  const longPress = useCallback(() => {
    onLongPressRef.current?.();
  }, []);
  const findOccur = useRef({ n: 0 });
  findOccur.current.n = 0;
  const onLinkPress = useCallback((url: string) => {
    const linked = parseChatLink(url);
    if (linked) {
      onChatLinkRef.current?.(linked);
      return false;
    }
    const artifact = parseSideboardArtifactLink(url);
    if (artifact) {
      onArtifactRef.current?.({ title: artifact });
      return false;
    }
    const sideboardFile = parseSideboardFileLink(url);
    if (sideboardFile) {
      openFile(sideboardFile);
      return false;
    }
    if (isWebUrl(url)) return true;
    const file = parseFilePathLink(url);
    if (file) {
      openFile(file);
      return false;
    }
    return false;
  }, [openFile]);
  const rules = useMemo(
    () =>
      markdownRules(
        streaming,
        chatId,
        openFile,
        (src) => onLocalImageRef.current?.(src),
        (artifact) => onArtifactRef.current?.(artifact),
        longPress,
        { query: findQuery, currentLocal: findLocal, occur: findOccur.current },
        remoteImages,
        diagrams,
      ),
    [streaming, chatId, remoteImages, diagrams, findQuery, findLocal, longPress, openFile],
  );
  const body = preparePhoneMarkdown(source);
  if (!body.trim()) return null;
  return (
    <Markdown
      markdownit={chatMarkdown}
      style={tone === 'user' ? userMarkdown : tone === 'ask' ? askMarkdown : agentMarkdown}
      rules={rules}
      onLinkPress={onLinkPress}
    >
      {body}
    </Markdown>
  );
}

