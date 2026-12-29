import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { Pressable, SafeAreaView, ScrollView, Text, TextInput, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  CreateChatSheet,
  type CreateMode,
} from './chat-ui';
import { FilterGlyph, ProjectGlyph, WorktreeStatusIcon, worktreeStatusKind } from './sidebar-icons';
import { filterPhoneOrchestration, phoneOrgIndent } from './sidebar-filter';
import { phoneNoLeadYet } from './phone-lead';
import {
  AddButton,
  BrandMark,
  ChatRow,
  type PhoneChat,
  type PhonePrBadge,
  PrBadge,
} from './phone-chrome';
import { TagChip } from './phone-tag-chip';
import { PhoneReviewPrRow, type PhoneReviewPr } from './phone-prompts';
import type { PhoneDoneWhenChoice } from './phone-done-when';
import { usePhoneCloudAskCount } from './phone-cloud-asks-view';
import { onCloudPushOpened } from './phone-cloud-alerts';
import { chatUnderWorktreeLabel } from './phone-display';
import { MAC_ON_TEXT, NEEDS_MAC_TEXT } from './phone-create-away';
import type { PhoneNewChat } from './phone-cloud-new';
import type { PhoneAdd } from './phone-one-list';
import { PhoneStartingRows } from './phone-starting-rows';
import { palette, styles } from './styles';

export type PhoneWorktree = {
  id?: string;
  label: string;
  chats: PhoneChat[];
  tags?: string[];
  badge?: PhonePrBadge;
  blockedBy?: string[];
  /** Which side leads, and how old a copy is (phone-one-list.ts). */
  where?: string;
  readOnly?: boolean;
};

/** The cloud's part of the list: its orchestration chats, what is still starting, and opening a kept copy. */
export type PhoneAgentsCloud = { orchestration: PhoneChat[]; starting: PhoneNewChat[]; blocked?: string; oldHost: boolean; openKept?: (chatId: string) => void };

export type PhoneProject = {
  id?: string;
  name: string;
  path: string;
  repo?: string;
  kept?: boolean;
  worktrees: PhoneWorktree[];
  /** Set for a project no connected Mac has (phone-one-list.ts). */
  add?: PhoneAdd;
  starting?: PhoneNewChat[];
};

/** Blocked chats for the Needs you list. Tag filters do not hide them. */
export function collectNeedsYou(orchestration: PhoneChat[], projects: PhoneProject[]): PhoneChat[] {
  const rows: PhoneChat[] = [];
  const seen = new Set<string>();
  const add = (chat: PhoneChat) => {
    if (!chat.id || !chat.needsYou || !chat.blockedReason || seen.has(chat.id)) return;
    seen.add(chat.id);
    rows.push(chat);
  };
  for (const chat of orchestration) add(chat);
  for (const project of projects) {
    for (const worktree of project.worktrees) {
      for (const chat of worktree.chats) add(chat);
    }
  }
  return rows;
}

function matchesQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q.length === 0 || text.toLowerCase().includes(q);
}

export function PhoneAgentsScreen({
  deviceLabel,
  error,
  showOrchestration,
  orchestration,
  leadSupported,
  pendingAdd,
  filterOpen,
  onToggleFilter,
  query,
  onQuery,
  tagChoices,
  tagFilters,
  onToggleTag,
  onClearTags,
  filtering,
  projects,
  needsYou,
  reviews,
  reviewsError,
  reviewsReady,
  pendingReview,
  onOpenReview,
  onOpenCreate,
  onOpenChat,
  onArchiveChat,
  onAnswer,
  onDecide,
  onDoneWhen,
  onImage,
  onDesktops,
  onHistory,
  create,
  cloudAsks,
  offline = false,
  cloud,
  orchestrationAway,
}: {
  deviceLabel: string;
  error: string | null;
  showOrchestration: boolean;
  orchestration: PhoneChat[];
  /** The Mac sends Lead rows (an older Mac does not), so "No Lead yet" can be true. */
  leadSupported: boolean;
  pendingAdd: string | null;
  filterOpen: boolean;
  onToggleFilter: () => void;
  query: string;
  onQuery: (value: string) => void;
  tagChoices: string[];
  tagFilters: string[];
  onToggleTag: (tag: string) => void;
  onClearTags: () => void;
  filtering: boolean;
  projects: PhoneProject[];
  needsYou: PhoneChat[];
  reviews: PhoneReviewPr[];
  reviewsError: string | null;
  reviewsReady: boolean;
  pendingReview: string | null;
  onOpenReview: (pr: PhoneReviewPr) => void;
  onOpenCreate: (mode: CreateMode) => void;
  onOpenChat: (chatId: string) => void;
  onArchiveChat: (chatId: string) => void;
  onAnswer: (chatId: string, text: string, opts?: { planMode: false }) => void;
  onDecide: (
    chatId: string,
    id: string,
    decision: 'allow' | 'deny' | 'allow_session',
  ) => void;
  /** Fetches a Needs you row's latest screenshot over the E2E `media` op. */
  onImage: (chatId: string, path: string) => void;
  onDoneWhen: (chatId: string, choice: PhoneDoneWhenChoice, at: string) => void;
  onDesktops: () => void;
  onHistory: () => void;
  create: ComponentProps<typeof CreateChatSheet> | null;
  /** S3: a cloud workspace's `mcp-write` asks (PhoneCloudAsks), first in Needs you. */
  cloudAsks?: ReactNode;
  /** No Mac is connected and the list is the cloud host's: nothing only a Mac does is offered. */
  offline?: boolean;
  cloud?: PhoneAgentsCloud;
  /** New orchestration with no Mac connected; undefined asks the Mac. */
  orchestrationAway?: PhoneAdd;
}) {
  const cloudOrchestration = filterPhoneOrchestration(cloud?.orchestration ?? [], query);
  const startingOrchestration = cloud?.starting ?? [];
  const cloudAskCount = usePhoneCloudAskCount();
  const list = useRef<ScrollView>(null);
  useEffect(() => onCloudPushOpened(() => list.current?.scrollTo({ y: 0 })), []);
  const tagsOn = filterOpen || tagFilters.length > 0;
  const shownChats = (offline ? [] : needsYou).filter((chat) =>
    matchesQuery(`${chat.title} ${chat.blockedReason ?? ''} ${chat.preview ?? ''}`, query),
  );
  const shownReviews = (offline ? [] : reviews).filter((pr) =>
    matchesQuery(`${pr.repoName} ${pr.title} #${pr.number}`, query),
  );
  const queryOn = query.trim().length > 0;
  const shownOrchestration = new Set(orchestration.map((chat) => chat.id));
  const waiting = !offline && !reviewsReady && shownReviews.length === 0 && !reviewsError;
  const quiet =
    (offline || (reviewsReady && !reviewsError)) && shownChats.length === 0 && shownReviews.length === 0 && cloudAskCount === 0
      ? queryOn
        ? 'Nothing matched'
        : offline
          ? 'Nothing from your cloud needs you'
          : 'Nothing needs you'
      : null;
  // A chat already answered up in Needs you is listed again below as a plain row.
  const inNeedsYou = new Set(needsYou.map((chat) => chat.id));
  const answerHere = (chat: PhoneChat) => (inNeedsYou.has(chat.id) ? {} : { onAnswer, onDecide, onDoneWhen });
  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.chrome}>
        <BrandMark />
        <Text style={styles.chromeTitle} numberOfLines={1}>
          {deviceLabel}
        </Text>
        <Pressable onPress={onDesktops} hitSlop={8}>
          <Text style={styles.link}>Desktops</Text>
        </Pressable>
      </View>
      <ScrollView ref={list} style={styles.transcript} contentContainerStyle={styles.listPad} keyboardShouldPersistTaps="handled">
        <View style={styles.sectionRow}>
          <Text style={styles.sectionLabel}>Needs you</Text>
        </View>
        {cloudAsks}
        {shownChats.map((chat) => (
          <ChatRow
            key={`need:${chat.id}`}
            chat={chat}
            onOpen={() => onOpenChat(chat.id)}
            onArchive={() => onArchiveChat(chat.id)}
            onAnswer={onAnswer}
            onDecide={onDecide}
            onDoneWhen={onDoneWhen}
            onImage={onImage}
          />
        ))}
        {shownReviews.length > 0 ? (
          <Text style={styles.subsectionLabel}>Ready for review</Text>
        ) : null}
        {shownReviews.map((pr) => (
          <PhoneReviewPrRow
            key={pr.url}
            pr={pr}
            busy={pendingReview === pr.url}
            onOpen={() => onOpenReview(pr)}
          />
        ))}
        {reviewsError && !offline ? <Text style={[styles.meta, styles.error]}>{reviewsError}</Text> : null}
        {waiting ? <Text style={styles.meta}>Checking GitHub…</Text> : null}
        {quiet ? <Text style={styles.meta}>{quiet}</Text> : null}
        {showOrchestration || cloudOrchestration.length > 0 || startingOrchestration.length > 0 ? (
          <>
            <View style={[styles.sectionRow, styles.projectsHead]}>
              <Text style={styles.sectionLabel}>Orchestration</Text>
              {!orchestrationAway || orchestrationAway === 'away' ? (
                <AddButton
                  compact
                  label={orchestrationAway ? 'New orchestration' : 'Ask the Lead'}
                  hint={orchestrationAway ? 'New orchestration' : 'Send your Lead a new goal'}
                  busy={pendingAdd === 'orchestration'}
                  onPress={() => onOpenCreate({ kind: 'orchestration' })}
                />
              ) : null}
            </View>
            {orchestrationAway === 'needs-mac' ? (
              <Text style={styles.meta}>{cloud?.oldHost ? NEEDS_MAC_TEXT : `${NEEDS_MAC_TEXT}. To start one with it off, update your cloud host.`}</Text>
            ) : null}
            {orchestrationAway === 'mac-on' ? <Text style={styles.meta}>{MAC_ON_TEXT}</Text> : null}
            {!offline && phoneNoLeadYet(orchestration, query, leadSupported) ? (
              <Text style={styles.meta}>No Lead yet. Tap + and your first goal starts it.</Text>
            ) : null}
            <PhoneStartingRows chats={startingOrchestration} blocked={cloud?.blocked} />
            {cloudOrchestration.map((chat) => (
              <ChatRow key={chat.id} chat={chat} onOpen={() => onOpenChat(chat.id)} />
            ))}
            {(offline ? [] : orchestration).map((chat) => (
              <ChatRow
                key={chat.id}
                chat={chat}
                indent={phoneOrgIndent(chat, shownOrchestration)}
                showOrg
                onOpen={() => onOpenChat(chat.id)}
                onArchive={() => onArchiveChat(chat.id)}
                {...answerHere(chat)}
              />
            ))}
          </>
        ) : null}
        <View style={[styles.sectionRow, styles.projectsHead]}>
          <Text style={styles.sectionLabel}>Projects</Text>
          <Pressable
            style={[styles.filterBtn, tagsOn && styles.filterBtnOn]}
            onPress={onToggleFilter}
            accessibilityRole="button"
            accessibilityLabel="Filter projects and tags"
            accessibilityState={{ expanded: filterOpen }}
          >
            <FilterGlyph active={tagsOn} />
          </Pressable>
        </View>
        {filterOpen ? (
          <View style={styles.filterPanel}>
            <TextInput
              style={styles.input}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="Filter projects and tags…"
              placeholderTextColor={palette.muted}
              value={query}
              onChangeText={onQuery}
            />
            {tagChoices.length > 0 ? (
              <View
                style={styles.tagChoices}
                accessibilityLabel="Filter by tags. A workspace must have every selected tag."
              >
                {tagChoices.map((tag) => (
                  <TagChip
                    key={tag.toLowerCase()}
                    tag={tag}
                    selected={tagFilters.some((item) => item.toLowerCase() === tag.toLowerCase())}
                    filtering={tagFilters.length > 0}
                    onPress={() => onToggleTag(tag)}
                  />
                ))}
                {tagFilters.length > 0 ? (
                  <Pressable onPress={onClearTags} accessibilityRole="button" accessibilityLabel="Clear tags">
                    <Text style={styles.clearTags}>Clear</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
        {!filterOpen && tagFilters.length > 0 ? (
          <View style={styles.taggedRow}>
            <Text style={styles.taggedLabel}>Tagged</Text>
            {tagFilters.map((tag) => (
              <TagChip
                key={tag.toLowerCase()}
                tag={tag}
                selected
                filtering
                remove
                onPress={() => onToggleTag(tag)}
              />
            ))}
            {tagFilters.length > 1 ? (
              <Pressable onPress={onClearTags} accessibilityRole="button" accessibilityLabel="Clear tags">
                <Text style={styles.clearTags}>Clear</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {cloud?.oldHost && offline ? (
          <Text style={styles.meta}>Update your cloud host to start work with your Mac off: run sideboard cloud upgrade on your Mac.</Text>
        ) : null}
        {projects.length === 0 ? (
          <Text style={styles.meta}>{filtering ? 'Nothing matched' : 'No projects yet'}</Text>
        ) : null}
        {projects.map((project) => (
          <View key={project.id ?? project.path} style={styles.projectBlock}>
            <View style={styles.sectionRow}>
              <View style={styles.glyphRow}>
                <ProjectGlyph />
                <Text style={styles.projectName} numberOfLines={1}>
                  {project.name}
                </Text>
              </View>
              {(project.add ? project.add === 'away' : project.path && !offline) ? (
                <AddButton
                  compact
                  label="New workspace"
                  hint={`New workspace in ${project.name}`}
                  busy={Boolean(project.path) && pendingAdd === `project:${project.path}`}
                  onPress={() => onOpenCreate({ kind: 'project', repoPath: project.path, projectId: project.id, name: project.name })}
                />
              ) : null}
            </View>
            {project.add === 'needs-mac' ? <Text style={styles.meta}>{NEEDS_MAC_TEXT}</Text> : null}
            {project.add === 'mac-on' ? <Text style={styles.meta}>{MAC_ON_TEXT}</Text> : null}
            <PhoneStartingRows chats={project.starting ?? []} blocked={cloud?.blocked} />
            {project.worktrees.map((worktree) => {
              const anchor = worktree.chats[0];
              return (
                <View key={worktree.id ?? `${project.path}:${worktree.label}`} style={styles.worktreeBlock}>
                  <View
                    style={[
                      styles.sectionRow,
                      styles.worktreeHead,
                      worktree.tags?.length || worktree.blockedBy?.length ? styles.worktreeHeadTagged : null,
                    ]}
                  >
                    <View style={styles.worktreeIdentity}>
                      <View style={styles.worktreeTitle}>
                        <WorktreeStatusIcon kind={worktreeStatusKind(worktree.chats)} />
                        <Text style={styles.worktreeName} numberOfLines={1}>
                          {worktree.label}
                        </Text>
                        {worktree.badge ? <PrBadge badge={worktree.badge} /> : null}
                      </View>
                      {worktree.where ? <Text style={styles.meta}>{worktree.where}</Text> : null}
                      {worktree.blockedBy?.length ? (
                        <Text style={styles.blockedBy} numberOfLines={1}>
                          {`Blocked by ${worktree.blockedBy.join(', ')}`}
                        </Text>
                      ) : null}
                      {worktree.tags?.length ? (
                        <View style={styles.tagRow}>
                          {worktree.tags.map((tag) => (
                            <TagChip
                              key={tag}
                              tag={tag}
                              plain
                              selected={tagFilters.some((item) => item.toLowerCase() === tag.toLowerCase())}
                              filtering={tagFilters.length > 0}
                              onPress={() => onToggleTag(tag)}
                            />
                          ))}
                        </View>
                      ) : null}
                    </View>
                    {anchor && !worktree.readOnly && !offline ? (
                      <AddButton
                        compact
                        label="Add agent"
                        hint={`Add agent to ${worktree.label}`}
                        busy={pendingAdd === `worktree:${anchor.id}`}
                        onPress={() => onOpenCreate({ kind: 'worktree', chatId: anchor.id, label: worktree.label })}
                      />
                    ) : null}
                  </View>
                  {worktree.chats.map((chat) => (
                    <View key={chat.id}>
                      <ChatRow
                        chat={chatUnderWorktreeLabel(chat, worktree.badge)}
                        onOpen={() => onOpenChat(chat.id)}
                        onArchive={worktree.readOnly || chat.cloud ? undefined : () => onArchiveChat(chat.id)}
                        {...(worktree.readOnly || chat.cloud ? {} : answerHere(chat))}
                      />
                      {/* The same chat's copy in the cloud, kept for a merge or rebase that stopped there. */}
                      {chat.keptCopy && cloud?.openKept ? (
                        <Pressable onPress={() => cloud.openKept?.(chat.id)} accessibilityRole="button" hitSlop={6}>
                          <Text style={styles.link}>Finish in your cloud</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))}
                </View>
              );
            })}
          </View>
        ))}
        {offline ? null : (
          <Pressable style={styles.historyButton} onPress={onHistory} accessibilityRole="button">
            <Text style={styles.link}>Archived chats</Text>
          </Pressable>
        )}
      </ScrollView>
      {error ? <Text style={[styles.error, styles.errorPad]}>{error}</Text> : null}
      {create ? <CreateChatSheet {...create} /> : null}
    </SafeAreaView>
  );
}
