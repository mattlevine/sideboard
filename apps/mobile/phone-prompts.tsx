import { type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { showsStopNotice } from './labels';
import { InlineMarkdownText, inlineMarkdownPlain } from './inline-markdown-text';
import { MarkdownText } from './markdown';
import { DecisionFields } from './phone-decision';
import { rowDraft, type PhoneListDraft } from './phone-display';
import { DraftAnswer } from './phone-draft';
import { palette, styles } from './styles';

type AskOption = { label: string; description?: string };
type AskQuestion = { question: string; header?: string; options: AskOption[] };

export type PhonePermissionDecision = 'allow' | 'deny' | 'allow_session';

export type PhonePermission = {
  id: string;
  title: string;
  detail: string;
  path?: string;
  allowSession: boolean;
  sessionLabel?: string;
  defaultToNo?: boolean;
};

export type PhoneListAsk = {
  questions: Array<{
    question: string;
    header?: string;
    options: Array<{ label: string; description?: string }>;
  }>;
  /** A Post, Image, or Comment draft: the row shows its text, images, and two buttons. */
  draft?: PhoneListDraft;
};

export type PhoneListPlan = { text: string };

export type PhoneDecisionField = {
  name: string;
  label: string;
  value?: string;
  required?: boolean;
  type?: string;
  options?: string[];
};

/** Artifact acknowledge or schema form on a Needs you row. */
export type PhoneListDecision = {
  kind: 'artifact' | 'schema';
  id: string;
  title: string;
  summary?: string;
  text: string;
  fields?: PhoneDecisionField[];
  /** Scalar fields that did not fit on this row. */
  omitted?: string[];
};

/** Open PR waiting on this person's review. Same row the Needs you list shows beside a blocked chat. */
export type PhoneReviewPr = {
  repoPath: string;
  repoName: string;
  number: number;
  title: string;
  url: string;
  /** Set when a workspace for this pull request is already checked out. */
  chatId?: string;
};

export type PhoneListAnswer = {
  id: string;
  blockedReason?: string;
  ask?: PhoneListAsk;
  permission?: PhonePermission | null;
  plan?: PhoneListPlan;
  decision?: PhoneListDecision;
};

export function PhoneAsks({
  questions,
  chatId,
  onChatLink,
  onPick,
}: {
  questions: AskQuestion[] | null;
  chatId: string;
  onChatLink: (id: string) => void;
  onPick: (label: string) => void;
}) {
  if (!questions?.length) return null;
  return (
    <>
      {questions.map((question) => (
        <View key={question.question} style={styles.ask}>
          {question.header ? <InlineMarkdownText style={list.header} text={question.header} /> : null}
          <MarkdownText text={question.question} tone="ask" chatId={chatId} onChatLink={onChatLink} />
          {question.options.map((option, index) => (
            <Pressable key={option.label} style={styles.option} onPress={() => onPick(option.label)}>
              <View style={styles.optionNum}>
                <Text style={styles.optionNumText}>{index + 1}</Text>
              </View>
              <View style={styles.optionBody}>
                <InlineMarkdownText style={styles.optionLabel} text={option.label} />
                {option.description ? <InlineMarkdownText style={styles.optionDesc} text={option.description} /> : null}
              </View>
            </Pressable>
          ))}
        </View>
      ))}
    </>
  );
}

/** Same Allow / Deny the desktop composer shows, pinned under every phone tab. */
export function PhonePermissionBar({
  prompt,
  onDecide,
}: {
  prompt: PhonePermission | null;
  onDecide: (id: string, decision: PhonePermissionDecision) => void;
}) {
  if (!prompt) return null;
  const deny = (
    <Pressable key="deny" style={styles.option} onPress={() => onDecide(prompt.id, 'deny')}>
      <Text style={styles.optionLabel}>Deny</Text>
    </Pressable>
  );
  const allow = (
    <Pressable key="allow" style={styles.option} onPress={() => onDecide(prompt.id, 'allow')}>
      <Text style={styles.optionLabel}>Allow</Text>
    </Pressable>
  );
  const denyFirst = prompt.defaultToNo === true;
  return (
    <View style={bar.wrap}>
      <Text style={styles.askText}>Permission</Text>
      <Text style={styles.optionLabel}>{prompt.title}</Text>
      {prompt.detail ? <Text style={styles.optionDesc}>{prompt.detail}</Text> : null}
      {prompt.path ? <Text style={styles.optionDesc}>{prompt.path}</Text> : null}
      {denyFirst ? deny : allow}
      {denyFirst ? allow : deny}
      {prompt.allowSession ? (
        <Pressable style={styles.option} onPress={() => onDecide(prompt.id, 'allow_session')}>
          <Text style={styles.optionLabel}>{prompt.sessionLabel || 'Allow for this session'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Plan waiting in the open chat. The plan itself is the chip in the
 * transcript above; this keeps Approve in reach while you read it.
 */
export function PhonePlanBar({ onApprove }: { onApprove: (() => void) | null }) {
  if (!onApprove) return null;
  return (
    <View style={[bar.wrap, planBar.row]}>
      <Text style={[styles.optionLabel, planBar.label]}>Plan ready</Text>
      <Pressable
        style={[styles.decision, styles.decisionAllow, planBar.button]}
        accessibilityRole="button"
        accessibilityLabel="Approve plan"
        onPress={onApprove}
      >
        <Text style={[styles.optionLabel, styles.decisionAllowLabel]}>Approve</Text>
      </Pressable>
    </View>
  );
}

/** Pinned under every tab of the open chat: a permission prompt, then plan approval. */
export function PhoneChatNotices({
  permission,
  onDecide,
  onApprove,
}: {
  permission: PhonePermission | null;
  onDecide: (id: string, decision: PhonePermissionDecision) => void;
  onApprove: (() => void) | null;
}) {
  return (
    <>
      <PhonePermissionBar prompt={permission} onDecide={onDecide} />
      <PhonePlanBar onApprove={onApprove} />
    </>
  );
}

/** Why the last turn stopped, at the end of a failed or stopped chat. Same note as the desktop. */
export function PhoneChatError({ chat }: { chat: { status: string; lastError?: string } | null }) {
  if (!chat || !showsStopNotice(chat)) return null;
  return (
    <View style={styles.chatError} accessibilityRole="alert">
      <Text style={styles.chatErrorLabel}>Stopped</Text>
      <Text style={styles.chatErrorText}>{chat.lastError}</Text>
    </View>
  );
}

const planBar = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  label: { flex: 1 },
  button: { flex: 0, minHeight: 40, paddingHorizontal: 20 },
});

function shownText(reason: string | undefined, value: string | undefined): string {
  const text = value?.trim() ?? '';
  if (!text) return '';
  if (reason?.includes(text)) return '';
  return text;
}


/**
 * Choices on a Needs you row. A tap answers that chat and does not open it.
 * Ask picks send the option label, the same prompt PhoneAsks sends.
 * Approve sends the plan text and the caller turns plan mode off.
 * Allow / Deny uses the same decision PhonePermissionBar sends.
 * An artifact acknowledge or a schema submit sends that prompt too.
 * A Post or Image draft sends its button label, which the Mac records on the draft.
 */
export function PhoneListNeedsYou({
  chat,
  busy = false,
  onAnswer,
  onDecide,
  onOpen,
  onImage,
}: {
  chat: PhoneListAnswer;
  busy?: boolean;
  /** Draft images, fetched over E2E `media`. */
  onImage?: (chatId: string, path: string) => void;
  /** Opens the chat. A plan is read there before it is approved. */
  onOpen?: () => void;
  onAnswer: (chatId: string, text: string, opts?: { planMode: false }) => void;
  onDecide: (chatId: string, id: string, decision: PhonePermissionDecision) => void;
}) {
  const reason = chat.blockedReason;
  let body: ReactNode = null;
  if (chat.permission?.id) {
    const prompt = chat.permission;
    const denyFirst = prompt.defaultToNo === true;
    const deny = (
      <Pressable
        key="deny"
        style={styles.decision}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel="Deny"
        onPress={() => onDecide(chat.id, prompt.id, 'deny')}
      >
        <Text style={[styles.optionLabel, denyFirst ? null : styles.decisionDenyText]}>Deny</Text>
      </Pressable>
    );
    const allow = (
      <Pressable
        key="allow"
        style={[styles.decision, denyFirst ? null : styles.decisionAllow]}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel="Allow"
        onPress={() => onDecide(chat.id, prompt.id, 'allow')}
      >
        <Text style={styles.optionLabel}>Allow</Text>
      </Pressable>
    );
    const detail = shownText(reason, prompt.detail);
    const path = shownText(reason, prompt.path);
    body = (
      <>
        {detail ? (
          <Text style={styles.optionDesc} numberOfLines={3}>
            {detail}
          </Text>
        ) : null}
        {path ? (
          <Text style={styles.optionDesc} numberOfLines={1}>
            {path}
          </Text>
        ) : null}
        <View style={styles.decisionRow}>
          {denyFirst ? deny : allow}
          {denyFirst ? allow : deny}
        </View>
        {prompt.allowSession ? (
          <Pressable
            style={list.choice}
            disabled={busy}
            accessibilityRole="button"
            onPress={() => onDecide(chat.id, prompt.id, 'allow_session')}
          >
            <Text style={styles.optionLabel}>{prompt.sessionLabel || 'Allow for this session'}</Text>
          </Pressable>
        ) : null}
      </>
    );
  } else if (chat.plan?.text) {
    body = (
      <View style={styles.decisionRow}>
        {onOpen ? (
          <Pressable
            style={styles.decision}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="Read the plan"
            onPress={onOpen}
          >
            <Text style={styles.optionLabel}>Read plan</Text>
          </Pressable>
        ) : null}
        <Pressable
          style={[styles.decision, styles.decisionAllow]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Approve plan"
          onPress={() => onAnswer(chat.id, chat.plan!.text, { planMode: false })}
        >
          <Text style={[styles.optionLabel, styles.decisionAllowLabel]}>Approve</Text>
        </Pressable>
      </View>
    );
  } else if (chat.ask?.draft && chat.ask.questions[0]) {
    body = (
      <DraftAnswer
        chatId={chat.id}
        text={chat.ask.questions[0].question}
        draft={rowDraft(chat.ask.draft, chat.ask.questions[0])}
        busy={busy}
        onAnswer={(text) => onAnswer(chat.id, text)}
        onImage={onImage}
      />
    );
  } else if (chat.ask?.questions.some((question) => question.options.length > 0)) {
    body = (
      <>
        {chat.ask.questions.map((question) => {
          // The row hides its reason line for this ask, so the question always renders here, as chat does.
          return (
            <View key={question.question} style={list.questionBlock}>
              {question.header ? <InlineMarkdownText style={list.header} text={question.header} /> : null}
              <MarkdownText text={question.question} tone="ask" chatId={chat.id} />
              {question.options.map((option) => (
                <Pressable
                  key={option.label}
                  style={({ pressed }) => [list.choice, pressed && !busy ? styles.pressedRow : null]}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={inlineMarkdownPlain(option.label)}
                  accessibilityHint={inlineMarkdownPlain(option.description)}
                  onPress={() => onAnswer(chat.id, option.label)}
                >
                  <InlineMarkdownText style={styles.optionLabel} text={option.label} />
                  {option.description ? (
                    <InlineMarkdownText style={styles.optionDesc} numberOfLines={2} text={option.description} />
                  ) : null}
                </Pressable>
              ))}
            </View>
          );
        })}
      </>
    );
  } else if (chat.decision && (chat.decision.text || chat.decision.fields?.length)) {
    body = (
      <DecisionFields
        decision={chat.decision}
        busy={busy}
        reason={reason}
        onSubmit={(text) => onAnswer(chat.id, text)}
      />
    );
  }
  if (!body) return null;
  return (
    <View
      style={[list.actions, busy ? list.busy : null]}
      pointerEvents={busy ? 'none' : 'auto'}
      accessibilityLabel="Answer without opening the chat"
    >
      {body}
    </View>
  );
}

/** A review-requested pull request on the Needs you list. A tap opens or creates that workspace. */
export function PhoneReviewPrRow({
  pr,
  busy = false,
  onOpen,
}: {
  pr: PhoneReviewPr;
  busy?: boolean;
  onOpen: () => void;
}) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.row,
        pressed && !busy ? review.pressed : null,
        busy ? review.busy : null,
      ]}
      disabled={busy}
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel={`${pr.repoName} pull request ${pr.number}, ${pr.title}. Opens the workspace.`}
      accessibilityState={{ disabled: busy }}
    >
      <View style={styles.rowMain}>
        <View style={styles.titleRow}>
          <Text style={[styles.rowTitle, styles.titleFlex]} numberOfLines={1}>
            {pr.title}
          </Text>
          <View style={[styles.prBadge, styles.prBadgeReview, review.badge]}>
            <Text style={[styles.prBadgeText, styles.prBadgeTextReview]}>{`#${pr.number}`}</Text>
          </View>
        </View>
        <Text style={styles.preview} numberOfLines={1}>
          {pr.repoName}
        </Text>
        <View style={styles.statusRow}>
          <View style={[styles.dot, styles.dotWarn]} />
          <Text style={styles.status}>{busy ? 'Opening…' : 'Review requested'}</Text>
        </View>
      </View>
    </Pressable>
  );
}

const review = StyleSheet.create({
  pressed: { backgroundColor: palette.hover },
  busy: { opacity: 0.55 },
  badge: { flexShrink: 0 },
});

const bar = StyleSheet.create({
  wrap: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 6,
    borderTopWidth: 1,
    borderTopColor: palette.border,
    backgroundColor: palette.bg,
  },
});

const list = StyleSheet.create({
  actions: { gap: 8, marginTop: 2 },
  busy: { opacity: 0.55 },
  questionBlock: { gap: 6 },
  header: {
    color: palette.secondary,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  choice: {
    backgroundColor: palette.bg,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    gap: 2,
  },
});
