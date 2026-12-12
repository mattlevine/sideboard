import { useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { PhoneViewer } from './phone-viewer';
import type { FilePathLink } from './file-link';
import { PhonePaneBody } from './phone-file-search';
import { PhoneOpenFiles } from './phone-open-files';
import type { PhoneCodeSelection } from './phone-code-ref';
import type { PhoneOpenDoc } from './phone-open-docs';
import { changeFilterFromReply } from './phone-change-scope';
import { keepPaneOnOpenedChat, staleChangeReply, type PhoneChangeScope, type PhonePaneId, type PhonePaneRow, type PhoneSide } from './phone-pane-types';
import { PhoneRightTop, type PhoneRightHeader } from './phone-right-header';
import { PhoneProofPane } from './phone-proof';
import { PROOF_UNSUPPORTED, proofFromPhoneReply, type PhoneProof } from './phone-proof-types';
import { palette } from './styles';

export { keepPaneOnOpenedChat };
export type { PhoneRightHeader };

export type PhoneTab = 'chat' | 'doc' | 'proof' | PhonePaneId;

const TABS: Array<{ id: PhonePaneId | 'proof'; label: string }> = [
  { id: 'files', label: 'All files' },
  { id: 'changes', label: 'Changes' },
  { id: 'checks', label: 'Checks' },
  { id: 'proof', label: 'Proof' },
];

export function usePhonePanes(send: (payload: object) => void, chatId: () => string | null) {
  const [pane, setPane] = useState<PhoneTab>('chat');
  const [side, setSide] = useState<PhoneSide | null>(null);
  const sideRef = useRef(side);
  sideRef.current = side;
  const requestedRef = useRef<{
    chatId: string;
    pane: PhonePaneId;
    query: string;
    scope?: PhoneChangeScope;
    commitSha?: string | null;
  } | null>(null);
  const [changeScope, setChangeScope] = useState<PhoneChangeScope>('commits');
  const [commitSha, setCommitSha] = useState<string | null>(null);
  const changeScopeRef = useRef(changeScope);
  const commitShaRef = useRef(commitSha);
  changeScopeRef.current = changeScope;
  commitShaRef.current = commitSha;
  const [fileQuery, setFileQuery] = useState('');
  const fileQueryRef = useRef('');
  const paneRef = useRef<PhoneTab>('chat');
  const queryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  paneRef.current = pane;
  const [proof, setProof] = useState<PhoneProof | null>(null);
  const proofRef = useRef(proof);
  proofRef.current = proof;

  function takeControl(control: object): boolean {
    const record = control as { op?: unknown; chatId?: unknown; message?: unknown; query?: unknown };
    const replyChat = typeof record.chatId === 'string' ? record.chatId : '';
    const proofReply = proofFromPhoneReply(control);
    if (proofReply) {
      // A reply for a chat left behind is dropped.
      if (proofReply.chatId === chatId()) setProof(proofReply);
      return true;
    }
    const waitingProof = proofRef.current?.loading ? proofRef.current : null;
    if (record.op === 'error' && waitingProof && (!replyChat || replyChat === waitingProof.chatId)) {
      const raw = typeof record.message === 'string' ? record.message : '';
      if (raw === 'invalid phone command' || raw === 'That agent is not on this Mac.') {
        setProof({ ...waitingProof, loading: false, note: raw === 'invalid phone command' ? PROOF_UNSUPPORTED : raw });
        return true;
      }
    }
    const wanted = requestedRef.current;
    const next = sideFromPhoneReply(control);
    if (next) {
      const replyQuery = typeof record.query === 'string' ? record.query : null;
      if (!wanted || wanted.pane !== next.pane || (replyChat && replyChat !== wanted.chatId)) return true;
      if (replyQuery != null && replyQuery !== wanted.query) return true;
      if (next.pane === 'changes' && staleChangeReply(wanted, next)) return true;
      requestedRef.current = null;
      setSide(next);
      return true;
    }
    if (record.op !== 'error' || !sideRef.current?.loading || !wanted) return false;
    if (replyChat && replyChat !== wanted.chatId) return false;
    const raw = typeof record.message === 'string' ? record.message : '';
    if (raw !== 'invalid phone command' && raw !== 'That agent is not on this Mac.') return false;
    requestedRef.current = null;
    const message =
      raw === 'invalid phone command'
        ? 'This Mac’s Sideboard app doesn’t have these tabs yet. Update Sideboard on the Mac.'
        : raw;
    setSide({ ...sideRef.current, loading: false, rows: [], note: message });
    return true;
  }

  function selectPane(next: PhoneTab, scope?: PhoneChangeScope, sha?: string | null) {
    const nextScope = next === 'changes' ? (scope ?? changeScopeRef.current) : changeScopeRef.current;
    const nextSha = next !== 'changes' ? commitShaRef.current : nextScope === 'commits' ? (sha === undefined ? commitShaRef.current : sha) : null;
    if (next === 'changes') {
      changeScopeRef.current = nextScope;
      commitShaRef.current = nextSha;
      setChangeScope(nextScope);
      setCommitSha(nextSha);
    }
    setPane(next);
    paneRef.current = next;
    if (next !== 'files' && queryTimer.current) {
      clearTimeout(queryTimer.current);
      queryTimer.current = null;
    }
    if (next === 'proof') {
      requestedRef.current = null;
      const id = chatId();
      if (!id) return;
      const previous = proofRef.current;
      // Keep the pairs on screen while the refresh is in flight (same chat only).
      const loading: PhoneProof =
        previous?.chatId === id
          ? { ...previous, loading: true, note: undefined }
          : { chatId: id, pairs: [], approveText: '', sendBackLead: '', loading: true };
      proofRef.current = loading;
      setProof(loading);
      send({ op: 'proof', chatId: id });
      return;
    }
    if (next !== 'files' && next !== 'changes' && next !== 'checks') {
      requestedRef.current = null;
      return;
    }
    const id = chatId();
    const query = next === 'files' ? fileQueryRef.current.trim() : '';
    const previous = sideRef.current;
    const keep = next === 'files' && previous?.pane === 'files';
    const keepChanges = next === 'changes' && previous?.pane === 'changes';
    const loading: PhoneSide = keep
      ? { pane: next, rows: previous.rows, note: previous.note, loading: true }
      : {
          pane: next,
          rows: [],
          loading: true,
          ...(keepChanges
            ? {
                commits: previous.commits,
                scopeStats: previous.scopeStats,
                hasLastTurnBase: previous.hasLastTurnBase,
                scope: nextScope,
                commitSha: nextSha,
              }
            : {}),
        };
    sideRef.current = loading;
    setSide(loading);
    if (!id) {
      requestedRef.current = null;
      return;
    }
    requestedRef.current = {
      chatId: id,
      pane: next,
      query,
      ...(next === 'changes' ? { scope: nextScope, commitSha: nextSha } : {}),
    };
    send({
      op: 'pane',
      chatId: id,
      pane: next,
      ...(next === 'changes' ? { scope: nextScope, ...(nextSha ? { commitSha: nextSha } : {}) } : {}),
      ...(query ? { query } : {}),
    });
  }

  function setFileSearch(value: string) {
    setFileQuery(value);
    fileQueryRef.current = value;
    if (queryTimer.current) clearTimeout(queryTimer.current);
    queryTimer.current = setTimeout(() => {
      queryTimer.current = null;
      if (paneRef.current !== 'files') return;
      selectPane('files');
    }, 250);
  }

  function setVisiblePane(next: PhoneTab) {
    if (next !== 'files' && queryTimer.current) {
      clearTimeout(queryTimer.current);
      queryTimer.current = null;
    }
    paneRef.current = next;
    setPane(next);
  }

  function askReview() {
    const id = chatId();
    if (!id) return;
    setVisiblePane('chat');
    send({ op: 'review', chatId: id });
  }

  return {
    pane,
    paneNow: () => paneRef.current,
    side,
    proof,
    fileQuery,
    changeScope,
    commitSha,
    setFileSearch,
    setPane: setVisiblePane,
    takeControl,
    selectPane,
    askReview,
  };
}

export function PhoneWorkspace({
  pane,
  docs,
  activeDocId,
  side,
  proof = null,
  onProofAnswer,
  header,
  onSelect,
  onReview,
  onSelectDoc,
  onCloseDoc,
  onOpenPath,
  onAddCodeRef,
  chatId,
  onLocalImage,
  onHeaderAction,
  workspace = true,
  fileQuery,
  changeScope,
  commitSha,
  onFileQuery,
  notice,
  children,
}: {
  pane: PhoneTab;
  docs: PhoneOpenDoc[];
  activeDocId: string | null;
  side: PhoneSide | null;
  proof?: PhoneProof | null;
  /** Approve / Send back on the Proof tab: a prompt to that chat. */
  onProofAnswer?: (chatId: string, text: string) => void;
  header: PhoneRightHeader | null;
  onSelect: (tab: PhoneTab, scope?: PhoneChangeScope, commitSha?: string | null) => void;
  onReview: () => void;
  onSelectDoc: (id: string) => void;
  onCloseDoc: (id: string) => void;
  fileQuery: string;
  changeScope: PhoneChangeScope;
  commitSha: string | null;
  onFileQuery: (value: string) => void;
  onOpenPath: (link: FilePathLink) => void;
  onAddCodeRef?: (ref: PhoneCodeSelection) => void;
  chatId?: string;
  onLocalImage?: (src: string, chatId?: string) => void;
  onHeaderAction: () => void;
  /** False for an orchestration chat: no worktree, so no files, changes, checks, or review. */
  workspace?: boolean;
  /** Pinned under a document or pane. The chat pane renders it above its own composer. */
  notice?: ReactNode;
  children: ReactNode;
}) {
  const open = docs.find((doc) => doc.id === activeDocId)?.viewer ?? null;
  return (
    <View style={styles.workspace}>
      {header && workspace ? (
        <PhoneRightTop header={header} onAction={onHeaderAction} />
      ) : null}
      {workspace || docs.length > 0 ? (
        <PhoneTabBar tab={pane} onSelect={onSelect} onReview={onReview} workspace={workspace} />
      ) : null}
      <PhoneOpenFiles
        docs={docs}
        activeId={pane === 'doc' ? activeDocId : null}
        onSelect={onSelectDoc}
        onClose={onCloseDoc}
      />
      <View style={styles.fill}>
        {pane === 'chat' ? (
          children
        ) : pane === 'doc' ? (
          <PhoneViewer
            inline
            viewer={open}
            onClose={() => {
              if (activeDocId) onCloseDoc(activeDocId);
            }}
            onOpenPath={onOpenPath}
            onAddCodeRef={onAddCodeRef}
            chatId={chatId}
            onLocalImage={onLocalImage}
          />
        ) : pane === 'proof' ? (
          <PhoneProofPane
            proof={proof}
            onRequestImage={(path, id) => onLocalImage?.(path, id)}
            onAnswer={(id, text) => onProofAnswer?.(id, text)}
          />
        ) : (
          <PhonePaneBody
            side={side}
            fileQuery={fileQuery}
            onFileQuery={onFileQuery}
            changeScope={changeScope}
            commitSha={commitSha}
            onChangeScope={(scope, sha) => onSelect('changes', scope, sha)}
            onOpenPath={(path) =>
              onOpenPath(
                pane === 'changes'
                  ? { path, view: 'diff', scope: changeScope, ...(commitSha ? { commitSha } : {}) }
                  : { path },
              )
            }
          />
        )}
      </View>
      {pane === 'chat' ? null : notice}
    </View>
  );
}

export function sideFromPhoneReply(control: object): PhoneSide | undefined {
  const record = control as Record<string, unknown>;
  if (record.op !== 'pane') return undefined;
  const pane = record.pane;
  if (pane !== 'files' && pane !== 'changes' && pane !== 'checks') return undefined;
  const rows = Array.isArray(record.rows) ? record.rows.flatMap(paneRow) : [];
  const note = typeof record.note === 'string' ? record.note : undefined;
  if (pane !== 'changes') return { pane, rows, note, loading: false };
  return {
    pane,
    rows,
    note,
    loading: false,
    ...changeFilterFromReply(record),
  };
}

function paneRow(value: unknown): PhonePaneRow[] {
  if (!value || typeof value !== 'object') return [];
  const row = value as { label?: unknown; path?: unknown; detail?: unknown; href?: unknown; status?: unknown };
  if (typeof row.label !== 'string' || !row.label) return [];
  const status = typeof row.status === 'string' && row.status.length > 0 && row.status.length <= 8 ? row.status : undefined;
  return [
    {
      label: row.label,
      ...(typeof row.path === 'string' ? { path: row.path } : {}),
      ...(typeof row.detail === 'string' ? { detail: row.detail } : {}),
      ...(typeof row.href === 'string' ? { href: row.href } : {}),
      ...(status ? { status } : {}),
    },
  ];
}

/** Chat sits with All files, Changes, Checks, Proof, and Review, under the workspace header. */
export function PhoneTabBar({
  tab,
  onSelect,
  onReview,
  workspace = true,
}: {
  tab: PhoneTab;
  onSelect: (tab: PhoneTab) => void;
  onReview: () => void;
  workspace?: boolean;
}) {
  return (
    <View style={styles.bar}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
        <Tab label="Chat" active={tab === 'chat'} onPress={() => onSelect('chat')} />
        {workspace
          ? TABS.map((item) => (
              <Tab key={item.id} label={item.label} active={tab === item.id} onPress={() => onSelect(item.id)} />
            ))
          : null}
      </ScrollView>
      {workspace ? (
        <Pressable onPress={onReview} hitSlop={8} style={styles.review}>
          <Text style={styles.reviewText}>Review</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Tab({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={styles.tab}>
      <Text style={[styles.tabText, active && styles.tabOn]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  workspace: { flex: 1 },
  fill: { flex: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: palette.border,
    backgroundColor: palette.elevated,
    minHeight: 40,
  },
  tabs: { alignItems: 'center', paddingHorizontal: 8, gap: 4 },
  tab: { paddingHorizontal: 8, paddingVertical: 10 },
  tabText: { color: palette.muted, fontSize: 13, fontWeight: '600' },
  tabOn: { color: palette.text },
  review: { paddingHorizontal: 12, paddingVertical: 10 },
  reviewText: { color: palette.accent, fontSize: 13, fontWeight: '600' },
});
