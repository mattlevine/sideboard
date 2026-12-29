import { useEffect, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  Alert,
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { AgentKindIcon, agentKindLabel, type AcpHarness } from './agent-icons';
import { rowStatus, rowStripe, type PhoneAttention } from './labels';
import { ToolImage } from './markdown';
import { InlineMarkdownText } from './inline-markdown-text';
import { canAnswerInline, needsYouRowReason, rowShowsAsk } from './phone-display';
import { phoneChatTitle } from './phone-lead';
import { LeadRoleLine } from './phone-lead-row';
import { OrgRollupBadge, type PhoneOrgRollup } from './phone-org-badge';
import {
  PhoneListNeedsYou,
  type PhoneListAsk,
  type PhoneListDecision,
  type PhoneListPlan,
  type PhonePermission,
  type PhonePermissionDecision,
} from './phone-prompts';
import type { PhoneDoneWhenChoice, PhoneListDoneWhen } from './phone-done-when';
import { palette, styles } from './styles';

export type PhoneChat = {
  id: string;
  title: string;
  status: string;
  preview: string;
  updatedAt: string;
  agent?: string; cloud?: string; keptCopy?: string; // the workspace with this chat's work, and one kept to finish it (phone-one-list.ts)
  acpHarness?: AcpHarness;
  prUrl?: string;
  prNumber?: string;
  prStatus?: string;
  attention?: PhoneAttention; // the Mac's state (core board/attention.ts); absent from older Macs
  needsYou?: boolean;
  orchestrator?: boolean;
  blockedReason?: string;
  /** Needs you for an unmet Done-when: opening lands on the Proof tab. */
  proof?: boolean;
  /** That verdict's misses, answered on the row. */
  doneWhen?: PhoneListDoneWhen;
  ask?: PhoneListAsk;
  permission?: PhonePermission | null;
  plan?: PhoneListPlan;
  decision?: PhoneListDecision;
  /** Needs you only: worktree path of the latest turn's last tool image. Fetched over `media`. */
  turnImage?: string;
  /** Why the last turn stopped, while the chat is in error. */
  lastError?: string;
  /** Sub-orchestrator: row id of the orchestrator it reports to. */
  reportsTo?: string;
  /** Sub-orchestrator level; absent at the top. */
  depth?: number;
  /** Earlier quota-chain chats this row stands for. */
  earlierIds?: string[];
  /** Orchestrator subtree counts and its most urgent state. */
  org?: PhoneOrgRollup;
  /** The person's Lead (`phone-lead.ts`): listed first, labeled "Lead", with its role on one line. */
  lead?: boolean;
  role?: string;
};

/** The workspace's one pull request label (core `prLabel`), as on the desktop sidebar. */
export type PhonePrBadgeId = 'new' | 'draft' | 'pending' | 'review' | 'open' | 'changes_requested' | 'ci_failing' | 'conflicts' | 'approved' | 'merged' | 'closed';

export type PhonePrBadge = {
  id: PhonePrBadgeId;
  /** The word: Pending, Review, CI failing, … */
  label: string;
  title: string;
};

const PHONE_PR_BADGE_IDS = new Set<PhonePrBadgeId>(['new', 'draft', 'pending', 'review', 'open', 'changes_requested', 'ci_failing', 'conflicts', 'approved', 'merged', 'closed']);

export type PhoneHistoryChat = {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  where: string;
  agent: string;
  acpHarness?: AcpHarness;
  workspace?: string;
};

/** Same mark as the desktop sidebar: outline cube over a blue offset plate. */
export function BrandMark({ size = 'sm' }: { size?: 'sm' | 'md' }) {
  const sm = size === 'sm';
  const frame = sm ? 22 : 36;
  const box = sm ? 14 : 22;
  const shift = sm ? 2.5 : 3.5;
  const radius = sm ? 3 : 4;
  const inset = (frame - box) / 2;
  return (
    <View style={{ width: frame, height: frame }}>
      <View
        style={{
          position: 'absolute',
          left: inset,
          top: inset,
          width: box,
          height: box,
          borderRadius: radius,
          backgroundColor: '#004070',
          transform: [{ rotate: '14deg' }, { translateX: shift }, { translateY: shift }],
        }}
      />
      <View
        style={{
          position: 'absolute',
          left: inset,
          top: inset,
          width: box,
          height: box,
          borderRadius: radius,
          borderWidth: sm ? 1.75 : 2,
          borderColor: palette.text,
          backgroundColor: 'transparent',
          transform: [{ rotate: '14deg' }],
        }}
      />
    </View>
  );
}

export function Brand() {
  return (
    <View style={styles.brand}>
      <BrandMark size="md" />
      <Text style={styles.brandName}>Sideboard</Text>
    </View>
  );
}

/** Desktop live row: spinning mark, shimmer verb, and the three dots. */
export function StreamStatus({ verb }: { verb: string }) {
  const spin = useRef(new Animated.Value(0)).current;
  const wave = useRef(new Animated.Value(0)).current;
  const dotA = useRef(new Animated.Value(0.35)).current;
  const dotB = useRef(new Animated.Value(0.35)).current;
  const dotC = useRef(new Animated.Value(0.35)).current;
  useEffect(() => {
    const spinLoop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 2400,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const waveLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(wave, {
          toValue: 1,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
        Animated.timing(wave, {
          toValue: 0,
          duration: 1100,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: false,
        }),
      ]),
    );
    const pulse = (dot: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(dot, { toValue: 1, duration: 450, useNativeDriver: true }),
          Animated.timing(dot, { toValue: 0.35, duration: 450, useNativeDriver: true }),
          Animated.delay(300),
        ]),
      );
    const dots = [pulse(dotA, 0), pulse(dotB, 150), pulse(dotC, 300)];
    spinLoop.start();
    waveLoop.start();
    for (const loop of dots) loop.start();
    return () => {
      spinLoop.stop();
      waveLoop.stop();
      for (const loop of dots) loop.stop();
    };
  }, [spin, wave, dotA, dotB, dotC]);
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  const color = wave.interpolate({ inputRange: [0, 1], outputRange: [palette.muted, palette.text] });
  return (
    <View style={styles.streamRow} accessibilityRole="text" accessibilityLabel={verb || 'Generating'}>
      <Animated.View style={{ transform: [{ rotate }] }}>
        <BrandMark size="sm" />
      </Animated.View>
      {verb ? (
        <Animated.Text style={[styles.streamVerb, { color }]} numberOfLines={2}>
          {verb}
        </Animated.Text>
      ) : (
        <View style={styles.streamVerb} />
      )}
      <View style={styles.streamDots}>
        {[dotA, dotB, dotC].map((dot, index) => (
          <Animated.View key={index} style={[styles.streamDot, { opacity: dot }]} />
        ))}
      </View>
    </View>
  );
}

/** Archive lives behind a long press, so each row does not carry its own button. */
export function confirmArchive(title: string, onArchive: () => void) {
  if (Platform.OS === 'ios') {
    ActionSheetIOS.showActionSheetWithOptions(
      { title, options: ['Archive', 'Cancel'], destructiveButtonIndex: 0, cancelButtonIndex: 1 },
      (index) => {
        if (index === 0) onArchive();
      },
    );
    return;
  }
  Alert.alert(title, undefined, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Archive', style: 'destructive', onPress: onArchive },
  ]);
}

export function ChatRow({
  chat,
  onOpen,
  onArchive,
  onAnswer,
  onDecide,
  onDoneWhen,
  onImage,
  indent = 0,
  showOrg = false,
}: {
  chat: PhoneChat;
  onOpen: () => void;
  onArchive?: () => void; // absent on a row the connected Mac does not have
  /** Sub-orchestrator level in the Orchestration list (↳ and a left inset). */
  indent?: number;
  /** Orchestration list only: the subtree count badge. */
  showOrg?: boolean;
  onAnswer?: (chatId: string, text: string, opts?: { planMode: false }) => void;
  onDecide?: (chatId: string, id: string, decision: PhonePermissionDecision) => void;
  onDoneWhen?: (chatId: string, choice: PhoneDoneWhenChoice, at: string) => void;
  /** Asks the Mac for a worktree image (E2E `media`). Set on Needs you rows only. */
  onImage?: (chatId: string, path: string) => void;
}) {
  const needsYou = Boolean(chat.needsYou && chat.blockedReason);
  const [held, setHeld] = useState<PhoneChat | null>(null);
  const answering = useRef(false);
  const view = held ?? chat;
  const inline = canAnswerInline(view) && Boolean(onAnswer && onDecide) && (needsYou || held != null);
  const askKey = chat.ask?.questions.map((question) => question.question).join('\n') ?? '';
  const decisionKey = chat.decision ? `${chat.decision.kind}:${chat.decision.id}` : '';
  useEffect(() => {
    if (!held) return;
    if (chat.needsYou && canAnswerInline(chat)) setHeld(null);
  }, [held, chat.needsYou, chat.blockedReason, chat.permission?.id, chat.plan?.text, askKey, decisionKey, chat.doneWhen?.at]);
  useEffect(() => {
    if (!held) {
      answering.current = false;
      return;
    }
    const timer = setTimeout(() => setHeld(null), 700);
    return () => clearTimeout(timer);
  }, [held]);
  const status = rowStatus(chat); const stripe = rowStripe(chat);
  const reason = needsYou && !(inline && rowShowsAsk(view)) ? needsYouRowReason(chat) : '';
  const main = (
    <Pressable
      style={styles.rowMain}
      onPress={onOpen}
      onLongPress={onArchive && (() => confirmArchive(phoneChatTitle(chat), onArchive))}
      delayLongPress={400}
      accessibilityRole="button"
      accessibilityHint={onArchive ? 'Opens the chat. Long press to archive.' : 'Opens the chat.'}
      accessibilityActions={onArchive ? [{ name: 'archive', label: 'Archive' }] : []}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'archive') onArchive?.();
      }}
    >
      <View style={styles.titleRow}>
        {indent > 0 ? <Text style={rowStyle.nested} accessibilityLabel="Reports to the orchestrator above">↳</Text> : null}
        <AgentKindIcon agent={chat.agent || ''} acpHarness={chat.acpHarness} />
        <Text style={[styles.rowTitle, styles.titleFlex]} numberOfLines={1}>{phoneChatTitle(chat)}</Text>
        {showOrg && chat.org ? <OrgRollupBadge org={chat.org} /> : null}
        {needsYou && chat.orchestrator && !chat.lead ? (
          <View style={styles.tag}>
            <Text style={styles.tagText}>Orchestrator</Text>
          </View>
        ) : null}
      </View>
      <LeadRoleLine chat={chat} />
      {needsYou && reason ? (
        <InlineMarkdownText style={[styles.preview, styles.previewNeed]} numberOfLines={2} text={reason} raw={!chat.ask} />
      ) : !needsYou ? (
        <Text style={styles.preview} numberOfLines={2}>
          {chat.preview || 'No messages yet'}
        </Text>
      ) : null}
      {status ? (
        <View style={styles.statusRow}>
          <View style={[styles.dot, styles[status.dot]]} />
          <Text style={[styles.status, styles.titleFlex]} numberOfLines={1}>
            {status.text}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
  // The latest screenshot, where the person decides. Loads once the row shows; tap for full size.
  const shot = needsYou && chat.turnImage && onImage ? (
    <ToolImage chatId={chat.id} path={chat.turnImage} autoLoad small onRequest={(path) => onImage(chat.id, path)} />
  ) : null;
  const inset = indent > 0 ? { marginLeft: 16 * indent } : null;
  if (!inline || !onAnswer || !onDecide) {
    return (
      <View style={[styles.row, inset, shot ? rowStyle.stack : null, stripe ? rowStyle[stripe] : null]}>
        {main}
        {shot}
      </View>
    );
  }
  return (
    <View style={[styles.row, inset, rowStyle.stack, rowStyle[stripe ?? 'needs_input']]}>
      {main}
      {shot}
      <PhoneListNeedsYou
        chat={view}
        busy={held != null}
        onOpen={onOpen}
        onDoneWhen={
          onDoneWhen
            ? (chatId, choice, at) => {
                if (answering.current) return;
                answering.current = true;
                setHeld(chat);
                onDoneWhen(chatId, choice, at);
              }
            : undefined
        }
        onAnswer={(chatId, text, opts) => {
          if (answering.current) return;
          answering.current = true;
          setHeld(chat);
          onAnswer(chatId, text, opts);
        }}
        onDecide={(chatId, id, decision) => {
          if (answering.current) return;
          answering.current = true;
          setHeld(chat);
          onDecide(chatId, id, decision);
        }}
      />
    </View>
  );
}

const rowStyle = StyleSheet.create({
  nested: { color: palette.muted, fontSize: 14 },
  stack: { flexDirection: 'column', alignItems: 'stretch', gap: 10 },
  // Same as the desktop: the stripe says the state once (amber needs input, red failed); the reason is plain text.
  needs_input: { borderLeftWidth: 3, borderLeftColor: palette.blocked },
  failed: { borderLeftWidth: 3, borderLeftColor: palette.err },
});

export function HistoryRow({
  chat,
  busy,
  pending,
  onRestore,
}: {
  chat: PhoneHistoryChat;
  busy: boolean;
  pending: boolean;
  onRestore: () => void;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.rowMain}>
        <View style={styles.titleRow}>
          <AgentKindIcon agent={chat.agent} acpHarness={chat.acpHarness} />
          <Text style={[styles.rowTitle, styles.titleFlex]} numberOfLines={1}>{chat.title}</Text>
          {chat.workspace ? (
            <View style={styles.historyWorkspace} accessibilityLabel={`Workspace ${chat.workspace}`}>
              <Text style={styles.historyWorkspaceText} numberOfLines={1}>
                {chat.workspace}
              </Text>
            </View>
          ) : null}
        </View>
        {chat.preview ? (
          <Text style={styles.preview} numberOfLines={2}>
            {chat.preview}
          </Text>
        ) : null}
        <Text style={styles.status}>
          {chat.where} · {agentKindLabel(chat.agent, chat.acpHarness)}
        </Text>
      </View>
      <Pressable
        style={styles.ghost}
        onPress={onRestore}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={`Restore ${chat.title}`}
      >
        <Text style={styles.ghostText}>{pending ? '…' : 'Restore'}</Text>
      </Pressable>
    </View>
  );
}

const PR_BADGE_TONE: Record<PhonePrBadgeId, { box: ViewStyle; text: TextStyle }> = {
  new: { box: styles.prBadgeNew, text: styles.prBadgeTextNew },
  draft: { box: styles.prBadgeDraft, text: styles.prBadgeTextDraft },
  pending: { box: styles.prBadgePending, text: styles.prBadgeTextPending },
  review: { box: styles.prBadgeReview, text: styles.prBadgeTextReview },
  open: { box: styles.prBadgePending, text: styles.prBadgeTextPending },
  changes_requested: { box: styles.prBadgeFix, text: styles.prBadgeTextFix },
  ci_failing: { box: styles.prBadgeFix, text: styles.prBadgeTextFix },
  conflicts: { box: styles.prBadgeFix, text: styles.prBadgeTextFix },
  approved: { box: styles.prBadgeApproved, text: styles.prBadgeTextApproved },
  merged: { box: styles.prBadgeMerged, text: styles.prBadgeTextMerged },
  closed: { box: styles.prBadgeClosed, text: styles.prBadgeTextClosed },
};

export function phonePrBadge(value: unknown): PhonePrBadge | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const badge = value as { id?: unknown; label?: unknown; title?: unknown };
  if (typeof badge.id !== 'string' || !PHONE_PR_BADGE_IDS.has(badge.id as PhonePrBadgeId)) {
    return undefined;
  }
  const id = badge.id as PhonePrBadgeId;
  const label = typeof badge.label === 'string' && badge.label.trim() ? badge.label.trim() : id;
  const title = typeof badge.title === 'string' && badge.title.trim() ? badge.title.trim() : label;
  return { id, label, title };
}

export function PrBadge({ badge }: { badge: PhonePrBadge }) {
  const tone = PR_BADGE_TONE[badge.id];
  return (
    <View style={[styles.prBadge, tone.box]} accessibilityLabel={badge.title}>
      <Text style={[styles.prBadgeText, tone.text]}>{badge.label}</Text>
    </View>
  );
}

export function AddButton({
  label,
  hint,
  busy,
  compact,
  onPress,
}: {
  label: string;
  hint: string;
  busy: boolean;
  /** Plus only. Rows that repeat down the list use this so the labels do not stack up. */
  compact?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      style={compact ? addStyle.compact : styles.addAgent}
      onPress={onPress}
      disabled={busy}
      hitSlop={compact ? 8 : undefined}
      accessibilityRole="button"
      accessibilityLabel={hint}
    >
      <Text style={[styles.addAgentPlus, compact ? addStyle.plus : null]}>{busy ? '…' : '+'}</Text>
      {compact ? null : <Text style={styles.addAgentText}>{busy ? 'Creating' : label}</Text>}
    </Pressable>
  );
}

const addStyle = StyleSheet.create({
  compact: {
    width: 32,
    height: 32,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  plus: { color: palette.muted, fontSize: 20, fontWeight: '400', marginTop: -2 },
});
