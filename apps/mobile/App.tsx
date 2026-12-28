import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { AudioRecorder } from 'expo-audio';
import { StatusBar } from 'expo-status-bar';
import {
  ComposerDock,
  DEFAULT_OPTIONS,
  IssuePicker,
  type AgentId,
  type ComposerOptions,
  type CreateMode,
  type CreateSelection,
  type FileChip,
  type LinkChip,
  type PhoneSources,
} from './chat-ui';
import { loadDesktops, saveDesktops, type SavedDesktop } from './desktops';
import { useSavedRelayUrl } from './use-saved-relay-url';
import { pickDocuments, pickPhotos, releaseAudioSession, startMic, stopMic, takePhoto, type PickedFile } from './media';
import { type FilePathLink } from './file-link';
import { type PhoneCodeSelection } from './phone-code-ref';
import { PhoneCodeRefChips } from './phone-file-select';
import { claimImageRequest, dropPendingImages, imageCacheKey, publishImage } from './media-cache';
import { EmptyChat } from './empty-chat';
import { MarkdownText, streamVerb, ToolImages, type ArtifactLink } from './markdown';
import { PhoneAsks, PhoneChatError, PhoneChatNotices, type PhonePermission, type PhoneReviewPr } from './phone-prompts';
import { usePhoneOpenDocs, artifactDocId, fileDocId } from './phone-open-docs';
import { viewerFromPhoneReply } from './phone-viewer';
import { keepPaneOnOpenedChat, PhoneWorkspace, usePhonePanes, type PhoneRightHeader } from './phone-tabs';
import { collectNeedsYou, PhoneAgentsScreen, type PhoneProject } from './phone-agents';
import { parsePhoneReviews, reviewPrCommand, usePhoneOutbound } from './phone-outbound'; import { opensOnProof } from './phone-proof-types';
import { createSealedRelayLink, lookupSealMaterial } from './phone-seal';
import { RELAY_UNREACHABLE, type RelayLink } from './relay-link';
import { parsePairingBlob, type SealMaterial } from '../../packages/core/src/remote/phone-e2ee';
import { PairMacScreen } from './pair-mac';
import { PhoneDesktopsScreen } from './phone-desktops';
import { usePhoneOneList } from './phone-one-list-hook'; import { phoneHostOffline, phoneLiveFrom } from './phone-one-list'; import { PhoneCloudHome } from './phone-cloud-offer';
import { applyCloudReply, forgetPhoneCloud, hydratePhoneCloud, pendingCloudEnrollCommand, phoneCloudEnrolledFor } from './phone-cloud';
import { projectCreateCommand } from './phone-create';
import { usePendingAdd, usePhoneCreateAway } from './phone-create-hooks';
import { AgentKindIcon } from './agent-icons';
import { SearchGlyph } from './sidebar-icons';
import {
  Brand,
  HistoryRow,
  type PhoneChat,
  type PhoneHistoryChat,
  confirmArchive,
  StreamStatus,
} from './phone-chrome';
import { ChatFindBar, MessageTextTool } from './chat-find';
import { currentLocalIndex, findBubbleSearchHits, nextChatSearchIndex, seedChatSearchQuery } from './chat-search';
import { filterPhoneOrchestration, filterPhoneProjects, phoneOrchestrationVisible, phoneSidebarChatIds, phoneTagChoices, togglePhoneTagFilter } from './sidebar-filter';
import { phoneChatTitle, phoneUpsertOrchestration } from './phone-lead';
import { phoneSidebarPayload } from './phone-sidebar-payload';
import { palette, styles } from './styles';
import { hostedPushRelay, usePhonePush } from './push';
import { parseServer } from './server-message';
import { useTransientError } from './transient-error';
import { composerOptionsFor, type PhoneAccountDefaults } from './account-defaults';
import { composerPlaceholder, historyCount, onMac } from './labels';
import { deliverPhoneMcpUi, PhoneMcpApps, type PhoneMcpUiControl } from './phone-mcp-app';
import { applyPhoneTurn, applyStream, autoLoadImageBubbles, liveTextTool, openedTranscript, phoneAskIsLive, phoneTurnPatch, pushBubble, refreshedTranscript, settleBubbles, startTextTool, type TextTool } from './transcript';
import { paintedFindStrings } from './find-surface';

type AskOption = { label: string; description?: string };
type AskQuestion = { question: string; options: AskOption[] };
type Bubble = { id: string; role: 'user' | 'agent'; text: string; streaming?: boolean; apps?: Array<{ id: string; tool: string }>; images?: string[] };
type Desktop = SavedDesktop & { online: boolean | null; expired: boolean };
type Transcript = {
  bubbles: Bubble[];
  questions: AskQuestion[] | null;
  working: boolean;
  activity?: string;
};
type Screen = 'loading' | 'desktops' | 'pair' | 'agents' | 'history' | 'chat';
type PhonePlace =
  | { kind: 'orchestration' }
  | { kind: 'project'; repoPath: string; worktree: string };
type PhoneControl =
  | { op: 'sidebar'; orchestration: PhoneChat[]; projects: PhoneProject[]; defaults?: PhoneAccountDefaults; reviews?: PhoneReviewPr[]; reviewsError?: string; reviewsReady?: boolean; leadSupported?: boolean; cloudHost?: string }
  | {
      op: 'history';
      chats: PhoneHistoryChat[];
      total?: number;
      next?: string;
      query?: string;
      after?: string;
    }
  | { op: 'restored'; chatId: string }
  | {
      op: 'opened';
      chat: PhoneChat;
      messages: Array<{ role: 'user' | 'agent'; text: string; streaming?: boolean; apps?: Array<{ id: string; tool: string }>; images?: string[] }>;
      place?: PhonePlace;
      options?: ComposerOptions;
      permission?: PhonePermission | null;
      refresh?: boolean;
    }
  | { op: 'assistant'; chatId: string; text: string; apps?: Array<{ id: string; tool: string }>; images?: string[] }
  | PhoneMcpUiControl
  | { op: 'stream'; chatId: string; text: string; activity?: string }
  | { op: 'ask'; chatId: string; text: string; questions: AskQuestion[] }
  | { op: 'permission'; chatId: string; prompt: PhonePermission | null }
  | { op: 'stopped'; chatId: string }
  | { op: 'media'; chatId: string; path: string; dataUrl?: string; missing?: boolean }
  | { op: 'error'; message: string; chatId?: string }
  | ({ op: 'sources'; repoPath: string; query?: string } & PhoneSources)
  | { op: 'models'; agent: AgentId; models: Array<{ id: string; label: string }> }
  | { op: 'dictated'; id: string; text: string }
  | ({ op: 'options'; chatId: string } & ComposerOptions)
  | ({
      op: 'header';
      chatId: string;
      visible?: boolean;
      branch?: string;
      additions?: number;
      deletions?: number;
      unpushed?: number;
      dirty?: boolean;
      ready?: boolean;
      title?: string;
      prUrl?: string;
      prNumber?: string;
      prStatus?: string;
      action?: string;
      actionLabel?: string;
    });

const DEFAULT_URL = 'wss://relay.sideboard.build/remote';
const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

const EMPTY: Transcript = { bubbles: [], questions: null, working: false };

function persist(desktops: Desktop[]) {
  void saveDesktops(desktops.map(({ deviceId, deviceLabel, sessionToken, hostPublicKey, phoneToken, notify }) => ({ deviceId, deviceLabel, sessionToken, hostPublicKey, phoneToken, ...(notify === false ? { notify: false as const } : {}) })));
}

function phoneCommand(payload: object) {
  return { type: 'prompt' as const, text: PHONE_CONTROL_PREFIX + JSON.stringify(payload) };
}

function decodePhoneReply(text: string): PhoneControl | null {
  if (!text.startsWith(PHONE_CONTROL_PREFIX)) return null;
  try {
    const value = JSON.parse(text.slice(PHONE_CONTROL_PREFIX.length)) as PhoneControl;
    if (!value || typeof value !== 'object' || typeof (value as { op?: unknown }).op !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}

export default function App() {
  const relay = useSavedRelayUrl(DEFAULT_URL);
  const [code, setCode] = useState('');
  const [pairing, setPairing] = useState(false);
  const [desktops, setDesktops] = useState<Desktop[]>([]);
  const [screen, setScreen] = useState<Screen>('loading');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [orchestration, setOrchestration] = useState<PhoneChat[]>([]);
  const [leadSupported, setLeadSupported] = useState(false);
  const [projects, setProjects] = useState<PhoneProject[]>([]);
  const [reviewInbox, setReviewInbox] = useState<{ reviews: PhoneReviewPr[]; error: string | null; ready: boolean }>({ reviews: [], error: null, ready: false });
  const [pendingReview, setPendingReview] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState('');
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [history, setHistory] = useState<PhoneHistoryChat[]>([]);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<string | null>(null);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [textTool, setTextTool] = useState<TextTool | null>(null);
  const [transcripts, setTranscripts] = useState<Record<string, Transcript>>({});
  const [permissionByChat, setPermissionByChat] = useState<Record<string, PhonePermission | null>>({});
  const [draft, setDraft] = useState('');
  const [error, setTransientError] = useTransientError();
  const errorRef = useRef<string | null>(null);
  const setError = (message: string | null, sticky = false) => (errorRef.current = message, setTransientError(message, sticky));
  const [pendingAdd, setPendingAdd, lostPendingAdd] = usePendingAdd((message) => setError(message, true));
  const [files, setFiles] = useState<FileChip[]>([]);
  const [links, setLinks] = useState<LinkChip[]>([]);
  const [codeRefs, setCodeRefs] = useState<Array<PhoneCodeSelection & { id: string }>>([]);
  const [chatOptions, setChatOptions] = useState<Record<string, ComposerOptions>>({});
  const [createMode, setCreateMode] = useState<CreateMode | null>(null);
  const [createDraft, setCreateDraft] = useState('');
  const [createFiles, setCreateFiles] = useState<FileChip[]>([]);
  const [createLinks, setCreateLinks] = useState<LinkChip[]>([]);
  const [createOptions, setCreateOptions] = useState<ComposerOptions>(DEFAULT_OPTIONS);
  const [sources, setSources] = useState<PhoneSources | null>(null);
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<AgentId, Array<{ id: string; label: string }>>>>({});
  const [listening, setListening] = useState(false);
  const [issuePickerFor, setIssuePickerFor] = useState<string | null>(null);
  const [rightHeader, setRightHeader] = useState<PhoneRightHeader | null | false>(null);
  const openDocs = usePhoneOpenDocs();

  const one = usePhoneOneList({ projects, desktops, activeId, relayUrl: relay.url, onMoved: openChat }); // the list, with the Mac on or off (C9)
  const tagChoices = useMemo(() => phoneTagChoices(one.projects, tagFilters), [one.projects, tagFilters]);
  const visibleOrchestration = useMemo(
    () => filterPhoneOrchestration(orchestration, sidebarQuery),
    [orchestration, sidebarQuery],
  );
  const showOrchestration = useMemo(
    () => phoneOrchestrationVisible(orchestration, sidebarQuery),
    [orchestration, sidebarQuery],
  );
  const visibleProjects = useMemo(
    () => filterPhoneProjects(one.projects, sidebarQuery, tagFilters),
    [one.projects, sidebarQuery, tagFilters],
  );
  const needsYouChats = useMemo(() => collectNeedsYou(orchestration, projects), [orchestration, projects]);
  const sidebarFiltering = sidebarQuery.trim().length > 0 || tagFilters.length > 0;

  useEffect(() => {
    setFilterOpen(false);
    setSidebarQuery('');
    setTagFilters([]);
  }, [activeId]);

  function toggleSidebarTag(tag: string) {
    setTagFilters((current) => togglePhoneTagFilter(current, tag));
  }

  const desktopsRef = useRef(desktops);
  const activeIdRef = useRef(activeId);
  const activeChatIdRef = useRef(activeChatId);
  const lastPhoneOpRef = useRef<string | null>(null);
  const headerOkRef = useRef(true);
  const headerPendingRef = useRef(false);
  const pendingImageRef = useRef<string | null>(null);
  const projectsRef = useRef(projects);
  const accountDefaultsRef = useRef<PhoneAccountDefaults | null>(null);
  const pendingTokenRef = useRef<string | null>(null);
  const pushQuietUntil = useRef(0);
  const screenRef = useRef(screen);
  const historyQueryRef = useRef('');
  const historyAfterRef = useRef<string | null>(null);
  const historyAppliedRef = useRef<string | null>(null);
  const historyNextRef = useRef<string | null>(null);
  const historyLoadingRef = useRef(false);
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recordingRef = useRef<AudioRecorder | null>(null);
  const micBusyRef = useRef(false);
  const dictateApplyRef = useRef<(text: string) => void>(() => undefined);
  const dictateIdRef = useRef<string | null>(null);
  const sourceQueryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transcriptScrollRef = useRef<ScrollView>(null);
  const pinTranscriptRef = useRef(true);
  const bubbleY = useRef<Record<string, number>>({});
  const selectionRef = useRef('');
  const attachedRef = useRef(false);
  const checkingHostsRef = useRef(false);
  const pendingSendRef = useRef<object | null>(null);
  const sealMaterialRef = useRef<SealMaterial | null>(null);
  const pairingCodeRef = useRef<string | null>(null);
  const onMessageRef = useRef<(raw: string, sealed?: boolean) => void>(() => undefined);
  const linkRef = useRef<RelayLink | null>(null);
  const pushHandlers = useRef({ openDesktop: (_deviceId: string) => undefined as void, openChat: (_chatId: string) => undefined as void, openCloud: () => undefined as void });
  desktopsRef.current = desktops;
  activeIdRef.current = activeId;
  activeChatIdRef.current = activeChatId;
  projectsRef.current = projects;
  screenRef.current = screen;
  if (!linkRef.current) {
    linkRef.current = createSealedRelayLink({
      material: (hint) => lookupSealMaterial(sealMaterialRef.current, desktopsRef.current, activeIdRef.current, pendingTokenRef.current, hint),
      wanted: () => (pendingTokenRef.current ? { sessionToken: pendingTokenRef.current } : null),
      url: () => relay.socketUrl(),
      onMessage: (raw, sealed) => onMessageRef.current(raw, sealed),
      onError: (message) => (checkingHostsRef.current = false, setError(message, message === RELAY_UNREACHABLE)),
      onOpen: () => (errorRef.current === RELAY_UNREACHABLE ? setError(null) : undefined),
      onClose: () => (detach(), lostPendingAdd(), pairingCodeRef.current = null, setPairing(false)),
      onNeedsRetry: () => {
        const tokens = screenRef.current === 'desktops' ? desktopsRef.current.map((row) => row.sessionToken) : [];
        if (tokens.length === 0) return;
        checkingHostsRef.current = true;
        linkRef.current?.send({ type: 'list_hosts', sessionTokens: tokens });
      },
      hasHosts: () => screenRef.current === 'desktops' && desktopsRef.current.length > 0,
      attached: () => attachedRef.current,
      inChat: () => onMac(screenRef.current),
      sessionToken: () => {
        const id = activeIdRef.current;
        const desktop = id ? desktopsRef.current.find((row) => row.deviceId === id) : undefined;
        return desktop?.sessionToken ?? pendingTokenRef.current;
      },
    });
  }
  const link = linkRef.current;
  const push = usePhonePush({ relayUrl: relay.url, loaded: screen !== 'loading', desktops, send: (payload) => link.send(payload), onSent: () => { pushQuietUntil.current = Date.now() + 4000; }, handlers: pushHandlers });
  const panes = usePhonePanes((payload) => link.send(phoneCommand(payload)), () => activeChatIdRef.current);

  /** Stop recording and throw it away: nothing is there to take the words. */
  function dropRecording() {
    const current = recordingRef.current;
    if (!current) return;
    recordingRef.current = null;
    setListening(false);
    void stopMic(current).catch(() => undefined);
  }

  useEffect(() => {
    const releaseIfIdle = () => {
      if (!recordingRef.current) void releaseAudioSession();
    };
    releaseIfIdle();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') dropRecording();
      else if (state === 'active') releaseIfIdle();
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    headerOkRef.current = true;
  }, [activeId]);

  useEffect(() => {
    setRightHeader(null);
    if (screen !== 'chat' || !activeChatId) return;
    let stopped = false;
    const tick = () => {
      if (stopped || !headerOkRef.current || !attachedRef.current) return;
      const busy = lastPhoneOpRef.current === 'open-file' || lastPhoneOpRef.current === 'media';
      if (busy) return;
      lastPhoneOpRef.current = 'header';
      headerPendingRef.current = true;
      link.send(phoneCommand({ op: 'header', chatId: activeChatId }));
    };
    tick();
    const timer = setInterval(tick, 15_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [screen, activeChatId, link]);

  function patchDesktop(sessionToken: string, patch: Partial<Desktop>) {
    setDesktops((prev) => {
      const next = prev.map((row) => (row.sessionToken === sessionToken ? { ...row, ...patch } : row));
      persist(next);
      return next;
    });
  }

  function remember(desktop: Desktop) {
    setDesktops((prev) => {
      const prior = prev.find((row) => row.deviceId === desktop.deviceId);
      const saved = { ...desktop, hostPublicKey: desktop.hostPublicKey || prior?.hostPublicKey || '', phoneToken: desktop.phoneToken || prior?.phoneToken || '', ...(prior?.notify === false ? { notify: false as const } : {}) };
      const next = [
        ...prev.filter((row) => row.deviceId !== desktop.deviceId && row.sessionToken !== desktop.sessionToken),
        saved,
      ];
      persist(next);
      return next;
    });
  }

  function mapChats(apply: (chat: PhoneChat) => PhoneChat) {
    setOrchestration((prev) => prev.map(apply));
    setProjects((prev) =>
      prev.map((project) => ({
        ...project,
        worktrees: project.worktrees.map((worktree) => ({
          ...worktree,
          chats: worktree.chats.map(apply),
        })),
      })),
    );
  }

  function patchChat(chatId: string, patch: Partial<PhoneChat>) {
    mapChats((row) => (row.id === chatId ? { ...row, ...patch } : row));
  }

  function rememberOpened(chat: PhoneChat, place?: PhonePlace) {
    if (place?.kind === 'project' && place.repoPath) {
      const label = place.worktree || 'Worktree';
      setProjects((prev) =>
        prev.map((project) => {
          if (project.path !== place.repoPath) return project;
          const worktree = project.worktrees.find((row) => row.label === label);
          if (!worktree) {
            return { ...project, worktrees: [...project.worktrees, { label, chats: [chat] }] };
          }
          return {
            ...project,
            worktrees: project.worktrees.map((row) =>
              row.label === label
                ? { ...row, chats: [...row.chats.filter((item) => item.id !== chat.id), chat] }
                : row,
            ),
          };
        }),
      );
      setOrchestration((prev) => prev.filter((row) => row.id !== chat.id));
      return;
    }
    const inProject = projectsRef.current.some((project) =>
      project.worktrees.some((worktree) => worktree.chats.some((row) => row.id === chat.id)),
    );
    if (inProject) {
      patchChat(chat.id, chat);
      return;
    }
    setOrchestration((prev) => phoneUpsertOrchestration(prev, chat));
  }

  function applyControl(control: PhoneControl, sealed: boolean) {
    if (deliverPhoneMcpUi(control)) return;
    if (control.op === 'permission' && control.chatId) {
      setPermissionByChat((prev) => ({ ...prev, [control.chatId]: control.prompt ?? null }));
      return;
    }
    if (control.op === 'sidebar') {
      const from = phoneLiveFrom(control, sealed, activeIdRef.current, Date.now()); if (!from) return; // the Mac seals; the relay could have written it
      const { orchestration: nextOrchestration, projects: nextProjects, leadSupported: hasLead } = phoneSidebarPayload(control);
      setOrchestration(nextOrchestration);
      setProjects(nextProjects); one.saw(from);
      setLeadSupported(hasLead);
      const inbox = parsePhoneReviews(control);
      if (inbox) setReviewInbox(inbox);
      if (control.defaults?.orchestration && control.defaults.worktree) {
        accountDefaultsRef.current = control.defaults;
      }
      const id = activeChatIdRef.current;
      // A quota failover replaces the open orchestrator's row: follow it to the newest chat.
      const { ids, tip } = phoneSidebarChatIds(nextOrchestration, nextProjects, id);
      if (tip && screenRef.current === 'chat') {
        openChat(tip, { orchestration: nextOrchestration, projects: nextProjects });
      } else if (id && screenRef.current === 'chat' && !ids.has(id)) {
        setActiveChatId(null);
        screenRef.current = 'agents';
        setScreen('agents');
      }
      const pending = push.consumePending(ids);
      if (pending) openChat(pending, { orchestration: nextOrchestration, projects: nextProjects });
      return;
    }
    if (control.op === 'history') {
      const query = control.query ?? '';
      const after = control.after ?? '';
      if (query !== historyQueryRef.current) return;
      if (after !== (historyAfterRef.current ?? '')) return;
      if (after !== '' && after === historyAppliedRef.current) return;
      historyAppliedRef.current = after;
      historyLoadingRef.current = false;
      setHistoryLoading(false);
      setPendingRestore(null);
      const chats = Array.isArray(control.chats)
        ? control.chats.filter((chat) => chat?.id && chat.title)
        : [];
      if (after) {
        setHistory((prev) => {
          const seen = new Set(prev.map((chat) => chat.id));
          return [...prev, ...chats.filter((chat) => !seen.has(chat.id))];
        });
      } else {
        setHistory(chats);
      }
      const next = control.next ?? null;
      historyNextRef.current = next;
      setHistoryTotal(typeof control.total === 'number' ? control.total : chats.length);
      return;
    }
    if (control.op === 'restored' && control.chatId) {
      const chatId = control.chatId;
      setPendingRestore(null);
      setHistory((prev) => prev.filter((chat) => chat.id !== chatId));
      setHistoryTotal((total) => Math.max(0, total - 1));
      return;
    }
    if (control.op === 'opened' && control.refresh) { if (control.chat?.id === activeChatIdRef.current) setTranscripts((prev) => ({ ...prev, [control.chat.id]: refreshedTranscript(prev[control.chat.id], control.chat.id, control.messages, control.chat.status) })); return; }
    if (control.op === 'opened' && control.chat?.id) {
      const chat = { ...control.chat, agent: control.chat.agent || control.options?.agent };
      if (chat.id !== activeChatIdRef.current) {
        clearChatTools();
        openDocs.closeAll(); setCodeRefs([]);
      }
      setPendingAdd(null);
      setPendingReview(null);
      setCreateMode(null);
      if (control.options) {
        setChatOptions((prev) => ({ ...prev, [chat.id]: control.options! }));
      }
      rememberOpened(chat, control.place);
      setPermissionByChat((prev) => ({ ...prev, [chat.id]: control.permission ?? null }));
      if (!keepPaneOnOpenedChat(panes.paneNow(), chat.id === activeChatIdRef.current)) panes.setPane('chat');
      setActiveChatId(chat.id);
      screenRef.current = 'chat';
      setScreen('chat');
      setTranscripts((prev) => ({
        ...prev,
        [chat.id]: openedTranscript(chat.id, control.messages, chat.status),
      }));
      return;
    }
    if (control.op === 'stream' && control.chatId) {
      const chatId = control.chatId;
      const text = control.text ?? '';
      const activity = control.activity ?? '';
      setTranscripts((prev) => ({
        ...prev,
        [chatId]: applyStream(prev[chatId] ?? EMPTY, text, activity),
      }));
      patchChat(chatId, {
        status: 'running',
        ...(text.trim()
          ? { preview: text.replace(/\s+/g, ' ').trim().slice(0, 90) }
          : {}),
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if ((control.op === 'assistant' || control.op === 'ask') && control.chatId) {
      const chatId = control.chatId;
      let live = false;
      setTranscripts((prev) => {
        const current = prev[chatId] ?? EMPTY;
        live = phoneAskIsLive(current);
        return {
          ...prev,
          [chatId]: applyPhoneTurn(current, {
            op: control.op,
            text: control.text,
            ...(control.op === 'assistant' ? { apps: control.apps, images: control.images } : {}),
            questions: control.op === 'ask' ? control.questions : null,
          }),
        };
      });
      const patch = phoneTurnPatch(control.op, control.text, { live });
      if (!patch.refreshQuestionsOnly) {
        patchChat(chatId, {
          status: 'idle',
          ...(patch.preview ? { preview: patch.preview } : {}),
          updatedAt: new Date().toISOString(),
        });
      } else {
        mapChats((row) =>
          row.id === chatId && phoneAskIsLive(row)
            ? { ...row, status: 'idle', updatedAt: new Date().toISOString() }
            : row,
        );
      }
      return;
    }
    if (control.op === 'stopped' && control.chatId) {
      const chatId = control.chatId;
      setTranscripts((prev) => ({
        ...prev,
        [chatId]: {
          ...(prev[chatId] ?? EMPTY),
          bubbles: settleBubbles((prev[chatId] ?? EMPTY).bubbles),
          working: false,
          questions: null,
          activity: '',
        },
      }));
      patchChat(chatId, { status: 'stopped' });
      return;
    }
    if (control.op === 'sources' && control.repoPath) {
      setSources({
        prs: Array.isArray(control.prs) ? control.prs : [],
        branches: Array.isArray(control.branches) ? control.branches : [],
        issues: Array.isArray(control.issues) ? control.issues : [],
        ...(control.warnings?.length ? { warnings: control.warnings } : {}),
      });
      return;
    }
    if (control.op === 'models' && control.agent) {
      const agent = control.agent;
      setModelsByAgent((prev) => ({ ...prev, [agent]: Array.isArray(control.models) ? control.models : [] }));
      return;
    }
    if (control.op === 'dictated') {
      if (control.id && control.id === dictateIdRef.current) {
        const spoken = control.text.trim();
        if (spoken) dictateApplyRef.current(spoken);
        else setError('Didn’t catch that. Try again.');
      }
      dictateIdRef.current = null;
      setListening(false);
      return;
    }
    if (control.op === 'options' && control.chatId) {
      const chatId = control.chatId;
      setChatOptions((prev) => ({
        ...prev,
        [chatId]: {
          agent: control.agent,
          model: control.model ?? null,
          effort: control.effort,
          fast: Boolean(control.fast),
          planMode: Boolean(control.planMode),
          autonomy: control.autonomy === 'full' ? 'full' : 'default',
        },
      }));
      return;
    }
    if (control.op === 'media' && control.path) {
      const key = imageCacheKey(control.chatId ?? '', control.path);
      publishImage(key, control.dataUrl ?? null, { missing: control.missing === true });
      if (pendingImageRef.current === key) { pendingImageRef.current = null; if (lastPhoneOpRef.current === 'media') lastPhoneOpRef.current = null; } // header poll resumes
      return;
    }
    const decision = viewerFromPhoneReply(
      control,
      openDocs.current(),
      lastPhoneOpRef.current === 'open-file',
      activeChatIdRef.current,
    );
    if (decision.handled) {
      lastPhoneOpRef.current = null;
      if (decision.viewer) openDocs.apply(decision.viewer);
      return;
    }
    if (control.op === 'header') {
      headerPendingRef.current = false;
      if (control.chatId && control.chatId !== activeChatIdRef.current) return;
      if (!control.visible || !control.branch) {
        setRightHeader(false);
        return;
      }
      setRightHeader({
        branch: control.branch,
        additions: control.additions ?? 0,
        deletions: control.deletions ?? 0,
        unpushed: control.unpushed ?? 0,
        dirty: Boolean(control.dirty),
        ready: Boolean(control.ready),
        ...(control.title ? { title: control.title } : {}),
        ...(control.prUrl ? { prUrl: control.prUrl } : {}),
        ...(control.prNumber ? { prNumber: control.prNumber } : {}),
        ...(control.prStatus ? { prStatus: control.prStatus } : {}),
        ...(control.action ? { action: control.action } : {}),
        ...(control.actionLabel ? { actionLabel: control.actionLabel } : {}),
      });
      return;
    }
    if (panes.takeControl(control)) return;
    if (control.op === 'error') {
      const askedMac = lastPhoneOpRef.current === 'media';
      if (control.message === 'invalid phone command' && lastPhoneOpRef.current === 'header') {
        headerPendingRef.current = false;
        headerOkRef.current = false;
        lastPhoneOpRef.current = null;
        return;
      }
      if (control.message === 'invalid phone command' && askedMac) {
        if (pendingImageRef.current) publishImage(pendingImageRef.current, null);
        pendingImageRef.current = null;
        lastPhoneOpRef.current = null;
        return;
      }
      historyLoadingRef.current = false;
      setHistoryLoading(false);
      setPendingAdd(null);
      setPendingReview(null);
      setPendingRestore(null);
      setError(control.message || 'Sideboard failed.');
      if (control.chatId) {
        const chatId = control.chatId;
        setTranscripts((prev) => ({
          ...prev,
          [chatId]: {
            ...(prev[chatId] ?? EMPTY),
            bubbles: settleBubbles((prev[chatId] ?? EMPTY).bubbles),
            working: false,
            activity: '',
          },
        }));
      }
    }
  }

  onMessageRef.current = (raw: string, sealed = false) => {
    const msg = parseServer(raw);
    if (!msg) return;
    if (msg.type === 'hosts') {
      checkingHostsRef.current = false;
      if (screenRef.current === 'desktops') setError(null);
      setDesktops((prev) => {
        const next = prev.map((row) => {
          const listed = msg.hosts.find((host) => host.sessionToken === row.sessionToken);
          if (!listed || !listed.deviceId) return { ...row, online: false, expired: true };
          return {
            ...row,
            deviceId: listed.deviceId,
            deviceLabel: listed.deviceLabel || row.deviceLabel,
            online: listed.online,
            expired: false,
          };
        });
        persist(next);
        return next;
      });
      return;
    }
    if (msg.type === 'paired') {
      const pinned = sealMaterialRef.current;
      const desktop: Desktop = { deviceId: msg.deviceId, deviceLabel: msg.deviceLabel, sessionToken: msg.sessionToken, hostPublicKey: pinned?.hostPublicKey ?? '', phoneToken: pinned?.phoneToken ?? '', online: true, expired: false };
      remember(desktop);
      sealMaterialRef.current = null;
      setActiveId(desktop.deviceId);
      pendingTokenRef.current = desktop.sessionToken;
      attachedRef.current = true;
      link.cancelResume();
      const pending = pendingSendRef.current;
      pendingSendRef.current = null;
      setError(null);
      pairingCodeRef.current = null; setPairing(false);
      if (pending) link.send(pending);
      if (screenRef.current === 'chat' && activeChatIdRef.current && !push.hasPending()) {
        link.send(phoneCommand({ op: 'open', chatId: activeChatIdRef.current }));
        if (headerOkRef.current) {
          lastPhoneOpRef.current = 'header';
          headerPendingRef.current = true;
          link.send(phoneCommand({ op: 'header', chatId: activeChatIdRef.current }));
        }
      } else {
        screenRef.current = 'agents';
        setScreen('agents');
        link.send(phoneCommand({ op: 'list' }));
      }
      void pendingCloudEnrollCommand().then((enroll) => {
        if (enroll) link.send(enroll);
      });
      return;
    }
    if (msg.type === 'assistant' || msg.type === 'ask_user') {
      if (msg.type === 'assistant') {
        const control = decodePhoneReply(msg.text);
        if (control) {
          if (!applyCloudReply(control as unknown as Record<string, unknown>, sealed)) applyControl(control, sealed);
          return;
        }
      }
      const id = activeChatIdRef.current;
      if (!id) return;
      setTranscripts((prev) => {
        const current = prev[id] ?? EMPTY;
        return {
          ...prev,
          [id]: {
            bubbles: pushBubble(current.bubbles, 'agent', msg.text),
            questions: msg.type === 'ask_user' ? msg.questions : null,
            working: false,
          },
        };
      });
      return;
    }
    if (msg.type === 'pong') {
      link.notePong();
      return;
    }
    if (msg.type === 'host_offline') {
      detach();
      pairingCodeRef.current = null; setPairing(false);
      const token = pendingTokenRef.current, away = phoneHostOffline({ screen: screenRef.current, token, checkingHosts: checkingHostsRef.current, desktops: desktopsRef.current, enrolled: phoneCloudEnrolledFor() !== null }); if (away === 'ignore') return;
      if (token) patchDesktop(token, { online: false });
      one.lost(); if (away) showList(away.list); // the list stays, from the cloud's copy
      setError(
        onMac(screenRef.current)
          ? 'That Mac is offline. Reconnecting…'
          : 'That Mac is offline. Open Sideboard on it, then choose it again.',
      );
      lostPendingAdd(); // said over the line above: the create is what needs a look
      const id = activeChatIdRef.current;
      if (id) {
        setTranscripts((prev) => ({
          ...prev,
          [id]: { ...(prev[id] ?? EMPTY), working: Boolean(pendingSendRef.current) },
        }));
      }
      link.scheduleResume();
      return;
    }
    if (msg.type === 'error') {
      if (msg.message === 'invalid message' && Date.now() < pushQuietUntil.current) return;
      const token = pendingTokenRef.current;
      if (token && /pair again/i.test(msg.message)) {
        patchDesktop(token, { online: false, expired: true });
        detach();
        pendingSendRef.current = null;
        link.cancelResume();
      }
      pairingCodeRef.current = null; setPairing(false);
      if (screenRef.current === 'pair') setError(msg.message, true);
      else setError(msg.message);
    }
  };

  function submitPairing(raw: string): boolean {
    const next = parsePairingBlob(raw);
    if (!next) return false;
    sealMaterialRef.current = { hostPublicKey: next.hostPublicKey, phoneToken: next.phoneToken };
    setError(null);
    setCode(raw.trim());
    pendingTokenRef.current = null;
    if (pairingCodeRef.current !== next.code) {
      pairingCodeRef.current = next.code;
      setPairing(true);
      link.send({ type: 'pair', code: next.code });
    }
    return true;
  }

  const detach = () => ((attachedRef.current = false), dropPendingImages(), one.dropped()); // image waits end now, not after IMAGE_WAIT_MS

  function showDesktops() {
    link.cancelResume();
    setError(null);
    attachedRef.current = false;
    pendingTokenRef.current = null;
    sealMaterialRef.current = null;
    pairingCodeRef.current = null; setPairing(false);
    activeIdRef.current = null;
    setActiveId(null);
    const tokens = desktopsRef.current.map((row) => row.sessionToken);
    if (tokens.length === 0) {
      screenRef.current = 'pair';
      setScreen('pair');
      return;
    }
    screenRef.current = 'desktops';
    setScreen('desktops');
    checkingHostsRef.current = true;
    link.send({ type: 'list_hosts', sessionTokens: tokens });
  }

  const showList = (deviceId: string | null) => (setActiveId((activeIdRef.current = deviceId)), setScreen((screenRef.current = 'agents')));
  function choose(desktop: Desktop) {
    setError(null);
    sealMaterialRef.current = null;
    pendingTokenRef.current = desktop.sessionToken;
    link.send({ type: 'resume', sessionToken: desktop.sessionToken });
  }

  function toggleNotify(deviceId: string) {
    const next = desktopsRef.current.map((row) => row.deviceId === deviceId ? { ...row, notify: row.notify === false } : row);
    setDesktops(next);
    persist(next);
  }

  function forget(deviceId: string) {
    const wasActive = activeIdRef.current === deviceId;
    const next = desktopsRef.current.filter((row) => row.deviceId !== deviceId);
    setDesktops(next);
    persist(next);
    if (next.length === 0) void forgetPhoneCloud(); // no pairing left to reach the cloud with: its saved list goes (§25.7)
    if (wasActive) {
      setActiveId(null);
      link.cancelResume();
      screenRef.current = next.length === 0 ? 'pair' : 'desktops';
      setScreen(screenRef.current);
    } else if (next.length === 0) setScreen((screenRef.current = 'pair'));
  }

  function showAgents() {
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    openDocs.closeAll();
    panes.setPane('chat');
    setError(null);
    screenRef.current = 'agents';
    setScreen('agents');
    if (attachedRef.current) link.send(phoneCommand({ op: 'list' }));
  }

  function sendHistory(query: string, after?: string) {
    historyQueryRef.current = query;
    historyAfterRef.current = after ?? null;
    if (!after) historyAppliedRef.current = null;
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    if (attachedRef.current) {
      link.send(
        phoneCommand({
          op: 'history',
          ...(query ? { query } : {}),
          ...(after ? { after } : {}),
        }),
      );
    }
  }

  function loadMoreHistory() {
    const after = historyNextRef.current;
    if (!after || historyLoadingRef.current) return;
    sendHistory(historyQueryRef.current, after);
  }
  function openDesktopArtifact(artifact: ArtifactLink) {
    const id = activeChatIdRef.current;
    if (!id) return;
    lastPhoneOpRef.current = 'open-file';
    openDocs.showOpening(artifactDocId(artifact.title), artifact.title);
    panes.setPane('doc');
    link.send(phoneCommand({
      op: 'open-artifact',
      chatId: id,
      title: artifact.title,
      ...(artifact.hint ? { hint: artifact.hint } : {}),
    }));
  }

  function openDesktopFile(file: FilePathLink) {
    const id = activeChatIdRef.current;
    if (!id) return;
    lastPhoneOpRef.current = 'open-file';
    openDocs.showOpening(fileDocId(file.path), file.path);
    panes.setPane('doc');
    link.send(
      phoneCommand({
        op: 'open-file',
        chatId: id,
        path: file.path,
        ...(file.startLine != null ? { startLine: file.startLine } : {}),
        ...(file.endLine != null ? { endLine: file.endLine } : {}),
        ...(file.view === 'diff' ? { view: 'diff' as const, ...(file.scope ? { scope: file.scope } : {}), ...(file.commitSha ? { commitSha: file.commitSha } : {}) } : {}),
      }),
    );
  }

  function requestDesktopImage(src: string, id = activeChatIdRef.current) { // a Needs you row passes its chat
    const key = imageCacheKey(id ?? '', src);
    if (!id || !claimImageRequest(key)) return; // retried after a drop or IMAGE_WAIT_MS
    lastPhoneOpRef.current = 'media';
    pendingImageRef.current = key;
    link.send(phoneCommand({ op: 'media', chatId: id, path: src }));
  }

  function closeTextTool() {
    setTextTool(null);
    selectionRef.current = '';
  }

  function clearChatTools() {
    setFindOpen(false);
    setFindQuery('');
    setFindIndex(0);
    closeTextTool();
  }

  function openFind() {
    const next = seedChatSearchQuery('', selectedId ? selectionRef.current : '');
    setFindOpen(true);
    if (next && next !== findQuery) {
      setFindQuery(next);
      setFindIndex(0);
    }
  }

  function toggleFind() {
    if (findOpen) {
      setFindOpen(false);
      return;
    }
    openFind();
  }

  function openChat(chatId: string, rows = { orchestration, projects }) {
    openDocs.closeAll(); setCodeRefs([]);
    panes.setPane('chat');
    setError(null);
    pinTranscriptRef.current = true;
    clearChatTools();
    setActiveChatId(chatId);
    screenRef.current = 'chat';
    setScreen('chat');
    link.send(phoneCommand({ op: 'open', chatId }));
    if (!opensOnProof(chatId, rows)) return;
    activeChatIdRef.current = chatId;
    panes.selectPane('proof'); // the unmet Done-when and Send back are there
  }

  function openReview(pr: PhoneReviewPr) {
    setError(null);
    if (pr.chatId) {
      openChat(pr.chatId);
      return;
    }
    setPendingReview(pr.url);
    link.send(phoneCommand(reviewPrCommand(pr)));
  }

  pushHandlers.current.openDesktop = (deviceId) => { const desktop = desktopsRef.current.find((row) => row.deviceId === deviceId); if (desktop) choose(desktop); };
  pushHandlers.current.openChat = openChat;
  pushHandlers.current.openCloud = () => (screenRef.current === 'chat' || screenRef.current === 'history' ? showAgents() : undefined);

  function requestSources(repoPath: string, query?: string) {
    if (sourceQueryTimer.current) clearTimeout(sourceQueryTimer.current);
    sourceQueryTimer.current = setTimeout(() => {
      link.send(phoneCommand({ op: 'sources', repoPath, ...(query ? { query } : {}) }));
    }, query ? 250 : 0);
  }

  function requestModels(agent: AgentId) {
    if (modelsByAgent[agent]) return;
    link.send(phoneCommand({ op: 'models', agent }));
  }

  function stampFiles(picked: PickedFile[]): FileChip[] {
    return picked.map((file, index) => ({ ...file, id: `${Date.now()}-${index}-${file.name}` }));
  }

  async function addPicked(kind: 'camera' | 'photos' | 'files', target: 'chat' | 'create') {
    try {
      setError(null);
      const picked = kind === 'camera' ? await takePhoto() : kind === 'photos' ? await pickPhotos() : await pickDocuments();
      if (picked.length === 0) return;
      const next = stampFiles(picked);
      if (target === 'create') setCreateFiles((prev) => [...prev, ...next]);
      else setFiles((prev) => [...prev, ...next]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleMic(apply: (text: string) => void) {
    if (micBusyRef.current) return;
    micBusyRef.current = true;
    try {
      setError(null);
      const current = recordingRef.current;
      if (current) {
        recordingRef.current = null;
        setListening(false);
        const audioBase64 = await stopMic(current);
        const id = `${Date.now()}`;
        dictateIdRef.current = id;
        dictateApplyRef.current = apply;
        link.send(phoneCommand({ op: 'dictate', id, audioBase64 }));
        return;
      }
      dictateApplyRef.current = apply;
      const recording = await startMic();
      if (AppState.currentState === 'background') void stopMic(recording).catch(() => undefined);
      else {
        recordingRef.current = recording;
        setListening(true);
      }
    } catch (err) {
      recordingRef.current = null;
      setListening(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      micBusyRef.current = false;
    }
  }

  function openCreate(mode: CreateMode) {
    setError(null);
    setCreateDraft('');
    setCreateFiles([]);
    setCreateLinks([]);
    const options = composerOptionsFor(mode.kind, accountDefaultsRef.current);
    setCreateOptions(options);
    setSources(null);
    setCreateMode(mode);
    if (mode.kind === 'project' && mode.repoPath) requestSources(mode.repoPath);
    requestModels(options.agent);
  }

  const away = usePhoneCreateAway({ mode: createMode, view: one, relayUrl: relay.url, sessionTokens: desktops.map((d) => d.sessionToken), hasSources: sources !== null, requestSources, listening, stopDictating: dropRecording, close: () => setCreateMode(null), report: setError });

  function submitCreate(body: {
    text: string;
    files: FileChip[];
    links: LinkChip[];
    options: ComposerOptions;
    selection: CreateSelection;
    cowboy: boolean;
  }) {
    const mode = away.mode;
    if (!mode || away.submit(body)) return;
    if (mode.kind === 'orchestration' && !body.text && body.files.length === 0 && body.links.length === 0) {
      setError('Tell the Lead what to take on.');
      return;
    }
    setError(null);
    const payloadFiles = body.files.map(({ name, dataBase64 }) => ({ name, dataBase64 }));
    const shared = {
      ...body.options,
      ...(body.text ? { prompt: body.text } : {}),
      ...(payloadFiles.length ? { files: payloadFiles } : {}),
      ...(body.links.length ? { links: body.links } : {}),
    };
    if (mode.kind === 'orchestration') {
      setPendingAdd('orchestration');
      link.send(phoneCommand({ op: 'create', where: 'orchestration', goal: body.text, ...shared }));
    } else if (mode.kind === 'worktree') {
      setPendingAdd(`worktree:${mode.chatId}`);
      link.send(phoneCommand({ op: 'create', where: 'worktree', chatId: mode.chatId, ...shared }));
    } else {
      setPendingAdd(`project:${mode.repoPath}`);
      link.send(phoneCommand(projectCreateCommand(mode.repoPath, body, shared)));
    }
    setCreateMode(null);
  }

  function archiveChat(chatId: string) {
    link.send(phoneCommand({ op: 'archive', chatId }));
  }

  function archiveOpenChat() {
    const id = activeChatIdRef.current;
    if (!id) return;
    archiveChat(id);
    showAgents();
  }

  function runHeaderAction() {
    if (!rightHeader || rightHeader === false || !rightHeader.action) return;
    const id = activeChatIdRef.current;
    if (!id) return;
    if (rightHeader.action === 'open-checks') {
      panes.selectPane('checks');
      return;
    }
    if (rightHeader.action === 'open-pr') {
      if (rightHeader.prUrl) void Linking.openURL(rightHeader.prUrl);
      return;
    }
    panes.setPane('chat');
    link.send(phoneCommand({ op: 'git', chatId: id, action: rightHeader.action }));
  }

  function showHistory() {
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    setError(null);
    setHistoryQuery('');
    setHistory([]);
    historyNextRef.current = null;
    setHistoryTotal(0);
    screenRef.current = 'history';
    setScreen('history');
    sendHistory('');
  }

  function onHistoryQuery(value: string) {
    setHistoryQuery(value);
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    historyTimerRef.current = setTimeout(() => {
      setHistory([]);
      historyNextRef.current = null;
      setHistoryTotal(0);
      sendHistory(value.trim());
    }, 250);
  }

  function restoreChat(chatId: string) {
    setError(null);
    setPendingRestore(chatId);
    link.send(phoneCommand({ op: 'restore', chatId }));
  }

  function addCodeRef(ref: PhoneCodeSelection) {
    setCodeRefs((prev) => [...prev, { ...ref, id: `${Date.now()}-${prev.length}` }]);
    panes.setPane('chat');
  }

  const { sendText, sendAnswer, answerFromList, decideFromList, doneWhenFromList } = usePhoneOutbound({
    activeChatIdRef,
    files,
    links,
    codeRefs,
    pinTranscriptRef,
    setTranscripts,
    setDraft,
    setFiles,
    setLinks,
    setCodeRefs,
    patchChat,
    chatOptions,
    command: phoneCommand,
    attachedRef,
    send: (payload) => link.send(payload),
    scheduleResume: () => link.scheduleResume(),
    pendingSendRef,
    token: () => {
      const desktopId = activeIdRef.current;
      const desktop = desktopId ? desktopsRef.current.find((row) => row.deviceId === desktopId) : undefined;
      return desktop?.sessionToken ?? pendingTokenRef.current ?? undefined;
    },
    setPermissionByChat,
  });

  useEffect(() => {
    if (!relay.loaded) return;
    let cancelled = false;
    void Promise.all([loadDesktops(), hydratePhoneCloud().catch(() => undefined)]).then(([saved]) => { // hydrated: a tapped notification can open the list
      if (cancelled) return;
      if (saved.length === 0) {
        setScreen('pair');
        return;
      }
      const rows = saved.map((row) => ({ ...row, online: null, expired: false }));
      desktopsRef.current = rows;
      setDesktops(rows);
      const wanted = push.takeDesktop();
      const opened = wanted ? rows.find((row) => row.deviceId === wanted) : undefined;
      setScreen((screenRef.current = 'desktops'));
      if (opened) choose(opened);
      checkingHostsRef.current = true;
      link.send({ type: 'list_hosts', sessionTokens: rows.map((row) => row.sessionToken) });
    });
    return () => {
      cancelled = true;
    };
  }, [relay.loaded]);

  const ordered = useMemo(() => {
    const rank = (desktop: Desktop) => (desktop.online ? 0 : desktop.expired ? 2 : 1);
    return [...desktops].sort(
      (a, b) => rank(a) - rank(b) || a.deviceLabel.localeCompare(b.deviceLabel),
    );
  }, [desktops]);

  const active = desktops.find((row) => row.deviceId === activeId) ?? null;
  const activeChat =
    orchestration.find((row) => row.id === activeChatId) ??
    projects.flatMap((project) => project.worktrees.flatMap((worktree) => worktree.chats)).find((row) => row.id === activeChatId) ??
    null;
  const activeWorktree = projects
    .flatMap((project) => project.worktrees)
    .find((worktree) => worktree.chats.some((chat) => chat.id === activeChatId));
  const activeIsProject = Boolean(activeWorktree);
  const listedPr = activeChat?.prNumber
    ? {
        ...(activeChat.prUrl ? { prUrl: activeChat.prUrl } : {}),
        prNumber: activeChat.prNumber,
        ...(activeChat.prStatus ? { prStatus: activeChat.prStatus } : {}),
      }
    : null;
  const chatHeader: PhoneRightHeader | null =
    !activeIsProject || rightHeader === false
      ? null
      : rightHeader
        ? rightHeader.prNumber
          ? rightHeader
          : { ...rightHeader, ...(listedPr ?? {}) }
        : activeWorktree
          ? {
              branch: activeWorktree.label,
              additions: 0,
              deletions: 0,
              unpushed: 0,
              dirty: false,
              ready: false,
              title: activeWorktree.label,
              ...(listedPr ?? {}),
            }
          : null;
  const activeRepoPath =
    projects.find((project) =>
      project.worktrees.some((worktree) => worktree.chats.some((chat) => chat.id === activeChatId)),
    )?.path ?? null;
  const activeOptions = (activeChatId && chatOptions[activeChatId]) || DEFAULT_OPTIONS;
  function patchActiveOptions(next: ComposerOptions) {
    const id = activeChatIdRef.current;
    if (!id || !link) return;
    setChatOptions((prev) => ({ ...prev, [id]: next }));
    link.send(phoneCommand({ op: 'options', chatId: id, ...next }));
  }
  const transcript = (activeChatId && transcripts[activeChatId]) || EMPTY;
  const autoLoadImages = useMemo(() => autoLoadImageBubbles(transcript.bubbles), [transcript.bubbles]);
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const selectedId = liveTextTool(textTool, transcript)?.id ?? null;
  useEffect(() => { if (textTool && !selectedId) closeTextTool(); }, [textTool, selectedId]);
  const findHits = useMemo(
    () => (findOpen ? findBubbleSearchHits(findQuery, transcript.bubbles, paintedFindStrings) : []),
    [findOpen, findQuery, transcript.bubbles],
  );
  const findSafeIndex = findHits.length ? findIndex % findHits.length : 0;
  const findPlace = findHits.map((hit) => `${hit.id}:${hit.local}`).join('|');

  useEffect(() => {
    if (!findOpen) return;
    const hit = findHits[findSafeIndex];
    if (!hit) return;
    pinTranscriptRef.current = false;
    const y = bubbleY.current[hit.id];
    if (y == null) return;
    transcriptScrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
  }, [findOpen, findSafeIndex, findPlace]);

  if (screen === 'loading') {
    return (
      <SafeAreaView style={styles.screen}>
        <StatusBar style="light" />
        <Brand />
      </SafeAreaView>
    );
  }

  if (screen === 'desktops') {
    return (
      <PhoneDesktopsScreen
        desktops={ordered}
        error={error && !checkingHostsRef.current ? error : null}
        onChoose={choose}
        onForget={forget}
        onToggleNotify={toggleNotify}
        pushSupported={hostedPushRelay(relay.url)}
        cloud={{ relayUrl: relay.url, sessionTokens: desktops.map((d) => d.sessionToken), onOpenList: (mac) => { const dial = mac ?? ordered[0]; showList(mac?.deviceId ?? null); if (dial && !dial.expired) choose(dial); } }}
        onPair={() => {
          setError(null);
          setScreen('pair');
        }}
      />
    );
  }

  if (screen === 'pair') {
    return (
      <PairMacScreen
        hasDesktops={desktops.length > 0}
        onDesktops={showDesktops}
        code={code}
        onChangeCode={setCode}
        relayUrl={relay.url}
        onChangeRelay={relay.setUrl}
        error={error}
        pairing={pairing}
        onSubmit={submitPairing}
        onPasteInvalid={() => setError('Paste the pairing line from the Mac.')}
        onClearError={() => setError(null)}
      />
    );
  }

  if (screen === 'agents') {
    return (
      <PhoneAgentsScreen
        deviceLabel={active?.deviceLabel || 'Chats'}
        error={error}
        showOrchestration={showOrchestration}
        orchestration={visibleOrchestration}
        leadSupported={leadSupported}
        pendingAdd={pendingAdd}
        filterOpen={filterOpen}
        onToggleFilter={() => setFilterOpen((open) => !open)}
        query={sidebarQuery}
        onQuery={setSidebarQuery}
        tagChoices={tagChoices}
        tagFilters={tagFilters}
        onToggleTag={toggleSidebarTag}
        onClearTags={() => setTagFilters([])}
        filtering={sidebarFiltering}
        projects={visibleProjects}
        offline={one.offline} cloud={one.cloud} orchestrationAway={one.orchestrationAway} needsYou={needsYouChats} cloudAsks={<><PhoneCloudHome relayUrl={relay.url} sessionTokens={desktops.map((d) => d.sessionToken)} onSend={(command) => link.send(command)} onOpen={(chatId) => void one.open(chatId)} />{one.modal}</>}
        reviews={reviewInbox.reviews}
        reviewsError={reviewInbox.error}
        reviewsReady={reviewInbox.ready}
        pendingReview={pendingReview}
        onOpenReview={openReview}
        onOpenCreate={openCreate}
        onOpenChat={(chatId) => one.open(chatId) || openChat(chatId)}
        onArchiveChat={archiveChat}
        onAnswer={answerFromList}
        onDecide={decideFromList} onDoneWhen={doneWhenFromList}
        onImage={(chatId, path) => requestDesktopImage(path, chatId)}
        onDesktops={showDesktops}
        onHistory={showHistory}
        create={
          createMode
            ? {
                mode: away.mode ?? createMode, ...away.sheet,
                sources,
                draft: createDraft,
                onChangeDraft: setCreateDraft,
                files: createFiles,
                links: createLinks,
                onRemoveFile: (id) => setCreateFiles((prev) => prev.filter((file) => file.id !== id)),
                onRemoveLink: (ref) => setCreateLinks((prev) => prev.filter((link) => link.ref !== ref)),
                options: createOptions,
                onChangeOptions: setCreateOptions,
                models: modelsByAgent[createOptions.agent] ?? [],
                onNeedModels: requestModels,
                listening,
                onClose: () => setCreateMode(null),
                onSubmit: submitCreate,
                onRequestSources: (query) => {
                  if (away.mode?.kind === 'project') requestSources(away.mode.repoPath, query);
                },
                onMic: () =>
                  void toggleMic((spoken) => {
                    setCreateDraft((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
                  }),
                onCamera: () => void addPicked('camera', 'create'),
                onPhotos: () => void addPicked('photos', 'create'),
                onFiles: () => void addPicked('files', 'create'),
              }
            : null
        }
      />
    );
  }


  if (screen === 'history') {
    return (
      <SafeAreaView style={styles.screen}>
        <StatusBar style="light" />
        <View style={styles.chrome}>
          <Pressable onPress={showAgents} hitSlop={8}>
            <Text style={styles.link}>Back</Text>
          </Pressable>
          <Text style={styles.chromeTitle} numberOfLines={1}>
            History
          </Text>
        </View>
        <View style={[styles.form, styles.historyForm]}>
          <Text style={[styles.hint, styles.historyLead]}>
            Archived chats from this Mac. Restore puts one back on the sidebar. The git branch stays.
          </Text>
          <TextInput
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="Search titles and archived transcripts"
            placeholderTextColor={palette.muted}
            value={historyQuery}
            onChangeText={onHistoryQuery}
          />
          <Text style={styles.meta}>
            {historyLoading && history.length === 0
              ? 'Loading…'
              : historyCount(historyTotal, historyQuery.trim().length > 0)}
          </Text>
        </View>
        <FlatList
          style={styles.transcript}
          data={history}
          keyExtractor={(chat) => chat.id}
          contentContainerStyle={styles.listPad}
          keyboardShouldPersistTaps="handled"
          onEndReached={loadMoreHistory}
          onEndReachedThreshold={0.4}
          ListEmptyComponent={
            historyLoading ? null : (
              <Text style={styles.meta}>
                {historyQuery.trim()
                  ? 'No archived chats match that search.'
                  : 'No archived chats yet.'}
              </Text>
            )
          }
          ListFooterComponent={
            historyLoading && history.length > 0 ? <Text style={styles.meta}>Loading more…</Text> : null
          }
          renderItem={({ item }) => (
            <HistoryRow
              chat={item}
              busy={pendingRestore !== null}
              pending={pendingRestore === item.id}
              onRestore={() => restoreChat(item.id)}
            />
          )}
        />
        {error ? <Text style={[styles.error, styles.errorPad]}>{error}</Text> : null}
      </SafeAreaView>
    );
  }

  const chatNotice = <PhoneChatNotices permission={permissionByChat[activeChatId ?? ''] ?? null} onDecide={(id, decision) => { if (activeChatId) link.send(phoneCommand({ op: 'permission', chatId: activeChatId, id, decision })); }} onApprove={activeChatId && activeChat?.plan?.text && !transcript.working ? () => answerFromList(activeChatId, activeChat.plan!.text, { planMode: false }) : null} />;
  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <SafeAreaView style={styles.screen}>
        <StatusBar style="light" />
        <View style={styles.chrome}>
          <Pressable onPress={showAgents} hitSlop={8}>
            <Text style={styles.link}>Back</Text>
          </Pressable>
          <View style={[styles.titleRow, styles.titleFlex]}>
            <AgentKindIcon agent={activeChat?.agent || chatOptions[activeChatId ?? '']?.agent || ''} acpHarness={activeChat?.acpHarness || chatOptions[activeChatId ?? '']?.acpHarness} />
            <Text style={styles.chromeTitle} numberOfLines={1}>
              {activeChat ? phoneChatTitle(activeChat) : 'Agent'}
            </Text>
          </View>
          <View style={styles.chromeActions}>
            <Pressable
              onPress={toggleFind}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Find in chat"
            >
              <SearchGlyph active={findOpen} />
            </Pressable>
            <Pressable onPress={() => confirmArchive(activeChat?.title || 'This chat', archiveOpenChat)} hitSlop={8} accessibilityRole="button" accessibilityLabel="Chat actions" accessibilityHint="Archive this chat"><Text style={styles.moreGlyph}>⋯</Text></Pressable>
            {transcript.working ? (
              <Pressable onPress={() => sendText('stop')} hitSlop={8}>
                <Text style={styles.link}>Stop</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
        <PhoneWorkspace
          pane={panes.pane}
          docs={openDocs.docs}
          activeDocId={openDocs.activeId}
          side={panes.side}
          proof={panes.proof} onProofAnswer={answerFromList}
          header={chatHeader}
          onSelect={panes.selectPane}
          onReview={panes.askReview}
          onSelectDoc={(id) => {
            openDocs.select(id);
            panes.setPane('doc');
          }}
          onOpenPath={openDesktopFile}
          onAddCodeRef={addCodeRef}
          chatId={activeChatId ?? undefined}
          onLocalImage={requestDesktopImage}
          onCloseDoc={(id) => {
            const next = openDocs.close(id);
            if (!next && panes.pane === 'doc') panes.setPane('chat');
          }}
          fileQuery={panes.fileQuery} changeScope={panes.changeScope} commitSha={panes.commitSha}
          onFileQuery={panes.setFileSearch}
          onHeaderAction={runHeaderAction}
          workspace={activeIsProject}
          notice={chatNotice}
        >
        {findOpen ? (
          <ChatFindBar
            query={findQuery}
            index={findSafeIndex}
            total={findHits.length}
            onQuery={(next) => {
              setFindQuery(next);
              setFindIndex(0);
            }}
            onNext={() => setFindIndex((i) => nextChatSearchIndex(i, findHits.length, 1))}
            onPrev={() => setFindIndex((i) => nextChatSearchIndex(i, findHits.length, -1))}
            onClose={() => setFindOpen(false)}
          />
        ) : null}
        <ScrollView
          ref={transcriptScrollRef}
          style={styles.transcript}
          scrollEventThrottle={16}
          onScroll={(event) => {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            pinTranscriptRef.current =
              contentSize.height - contentOffset.y - layoutMeasurement.height < 80;
          }}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => {
            if (pinTranscriptRef.current && selectedId == null) {
              transcriptScrollRef.current?.scrollToEnd({ animated: false });
            }
          }}
          contentContainerStyle={
            transcript.bubbles.length === 0 && !transcript.working && !transcript.questions
              ? styles.emptyFill
              : styles.listPad
          }
        >
          {transcript.bubbles.length === 0 && !transcript.working && !transcript.questions ? (
            <EmptyChat project={activeIsProject} />
          ) : null}
          {transcript.bubbles.map((bubble) => {
            const selecting = selectedId === bubble.id;
            const selectBubble = () => {
              const tool = startTextTool(transcriptRef.current, bubble);
              if (!tool) return;
              selectionRef.current = tool.text;
              setTextTool(tool);
            };
            return (
              <View
                key={bubble.id}
                onLayout={(event) => {
                  bubbleY.current[bubble.id] = event.nativeEvent.layout.y;
                }}
                style={[styles.bubble, bubble.role === 'user' ? styles.user : styles.agent]}
              >
                {selecting ? (
                  <>
                    <MessageTextTool text={bubble.text} selectionRef={selectionRef} />
                    <Pressable
                      onPress={closeTextTool}
                      accessibilityRole="button"
                      accessibilityLabel="Done selecting"
                    >
                      <Text style={styles.selectDone}>Done</Text>
                    </Pressable>
                  </>
                ) : (
                  <Pressable
                    onLongPress={selectBubble}
                    delayLongPress={350}
                  >
                    <MarkdownText
                      text={bubble.text}
                      tone={bubble.role === 'user' ? 'user' : 'agent'}
                      streaming={bubble.streaming === true}
                      chatId={activeChatId ?? ''}
                      onChatLink={openChat}
                      onFileLink={openDesktopFile}
                      onArtifact={openDesktopArtifact}
                      onLocalImage={requestDesktopImage}
                      onLongPress={selectBubble}
                      findQuery={findOpen ? findQuery : ''}
                      findLocal={currentLocalIndex(findHits, findSafeIndex, bubble.id)}
                    />
                    <ToolImages chatId={activeChatId ?? ''} paths={bubble.images} autoLoad={autoLoadImages.has(bubble.id)} onRequest={requestDesktopImage} />
                  </Pressable>
                )}
                {activeChatId && bubble.role !== 'user' ? <PhoneMcpApps apps={bubble.apps ?? []} chatId={activeChatId} send={(payload) => link?.send(phoneCommand(payload))} /> : null}
              </View>
            );
          })}
          {transcript.working ? (
            <StreamStatus
              verb={streamVerb(
                transcript.activity,
                transcript.bubbles.some((bubble) => bubble.streaming && bubble.text.trim().length > 0),
              )}
            />
          ) : null}
          <PhoneChatError chat={activeChat} />
          <PhoneAsks questions={transcript.questions} chatId={activeChatId ?? ''} onChatLink={openChat} onAnswer={sendAnswer} />
        </ScrollView>
        {chatNotice}
        {error ? <Text style={[styles.error, styles.errorPad]}>{error}</Text> : null}
        <PhoneCodeRefChips refs={codeRefs} onRemove={(id) => setCodeRefs((prev) => prev.filter((row) => row.id !== id))} />
        <ComposerDock
          draft={draft}
          placeholder={composerPlaceholder({
            orchestration: orchestration.some((row) => row.id === activeChatId),
            status: activeChat?.status,
            followUp: accountDefaultsRef.current?.followUp,
          })}
          onChangeDraft={setDraft}
          onSend={() => sendText(draft)}
          files={files}
          links={links}
          allowEmpty={codeRefs.length > 0}
          onRemoveFile={(id) => setFiles((prev) => prev.filter((file) => file.id !== id))}
          onRemoveLink={(ref) => setLinks((prev) => prev.filter((link) => link.ref !== ref))}
          options={activeOptions}
          onChangeOptions={patchActiveOptions}
          models={modelsByAgent[activeOptions.agent] ?? []}
          onNeedModels={requestModels}
          allowBrightsy={activeIsProject}
          listening={listening}
          onMic={() =>
            void toggleMic((spoken) => {
              setDraft((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
            })
          }
          onCamera={() => void addPicked('camera', 'chat')}
          onPhotos={() => void addPicked('photos', 'chat')}
          onFiles={() => void addPicked('files', 'chat')}
          onLinkIssue={
            activeRepoPath
              ? () => {
                  setSources(null);
                  setIssuePickerFor(activeRepoPath);
                  requestSources(activeRepoPath);
                }
              : undefined
          }
        />
        {issuePickerFor ? (
          <IssuePicker
            sources={sources}
            onClose={() => setIssuePickerFor(null)}
            onSearch={(query) => requestSources(issuePickerFor, query)}
            onPick={(issue) => {
              setLinks((prev) =>
                prev.some((link) => link.ref === issue.ref)
                  ? prev
                  : [...prev, { ref: issue.ref, title: issue.title, url: issue.url }],
              );
              setIssuePickerFor(null);
            }}
          />
        ) : null}
        </PhoneWorkspace>
      </SafeAreaView>
    </KeyboardAvoidingView>
  );
}

