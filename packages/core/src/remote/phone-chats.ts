import { randomUUID } from 'node:crypto';
import { classifyWorktreeListBadges, groupHomeBoardWorktrees, needsYouReviewRows, issueBlockedByIds, personNeedsYouBlock, prNonOwnerIds, type Attention } from '../board/home-board.js';
import { chatAttentionSeen } from '../store/chat-seen.js';
import { workspaceRowLabel, workspaceTagsFromGroup, worktreeAnchorLabel } from '../git/worktree-labels.js';
import {
  isAcpHarnessId,
  type AgentKind,
  type Autonomy,
  type Thread,
  type ThreadAttachment,
  type ThreadStatus,
  type AcpHarnessId,
} from '../types/thread.js';
import { isThinkingEffort, type ThinkingEffort } from '../types/thinking-effort.js';
import { latestTurnImagePath } from '../agents/tool-images.js';
import { latestPendingPlanQuestions } from '../plan/ask-user.js';
import { PLAN_FILE_REL } from '../plan/plan-present.js';
import type { RemoteAskQuestion } from './protocol.js';
import type { PhoneCloudReply } from './phone-cloud.js';
import { phoneListAsk, type PhoneListAsk } from './phone-list-ask.js';
import { loadAppSettings, resolveProjectReviewLabel } from '../store/app-settings.js';
import { isGlobalThread } from '../store/global-workspace.js';
import { phoneChainTip, type PhoneOrgFields } from './phone-org-rows.js';
import { phoneLeadOrgRows, type PhoneLeadFields } from './phone-lead.js';
import { findThreadByRef, listThreads, readThread } from '../store/thread-store.js';
import { isRemovedWorkspace, listWorkspaces } from '../store/workspaces.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import {
  parseOpenArtifact,
  phoneListDecision,
  type PhoneListDecision,
  type PhoneOpenArtifact,
  type PhoneShownReply,
} from './phone-artifact.js';
import {
  PHONE_HEADER_GIT_ACTIONS,
  type PhoneHeader,
  type PhoneHeaderGitAction,
} from './phone-header.js';
import { parsePhoneCodeRefs, type PhoneCodeRef } from './phone-code-refs.js';
import {
  parsePhonePane,
  phoneChangeScope,
  phoneCommitSha,
  type PhoneChangeScope,
  type PhonePaneReply,
  type PhonePaneRequest,
} from './phone-panes.js';
import { phoneAccountDefaults, type PhoneAccountDefaults } from './phone-defaults.js';
import type { PrLabelId } from '../board/pr-label.js';
import { phoneHeaderViewer, phonePrPill, type PhoneHeaderViewer } from './phone-header.js';
import { phoneReviewChatIds, phoneReviewPrFields, type PhoneReviewPr } from './phone-review-prs.js';
import type { PhoneProofReply } from './phone-proof.js';
import type { DoneWhenChoice } from '../review/done-when-answer.js';
import { phoneViewerLogin } from './phone-viewer-login.js';
import { permissionViewFromBlock, type PhonePermissionView } from './phone-permission.js';
import { lastErrorField, phonePreviewText, previewOf } from './phone-preview.js';
import { clip, listPhoneMessages, parsePhoneMcpUi, phoneVisibleText, type PhoneMcpAppsField, type PhoneMcpUiReply, type PhoneMcpUiRequest } from './phone-transcript.js';

/** Phone control rides in prompt text. The leading NUL keeps a person from typing it. */
export const PHONE_CONTROL_PREFIX = '\u0000sb.phone\n';

/** Same Approve message as the desktop composer with an empty notes field. */
export function phonePlanApproveText(): string {
  return `Implement the plan in ${PLAN_FILE_REL}.`;
}

export { phoneAskQuestions, type PhoneListAsk, type PhoneListAskQuestion } from './phone-list-ask.js';

export interface PhoneListPlan {
  /** Prompt text for Approve. The phone also turns plan mode off. */
  text: string;
}

export interface PhoneChatSummary extends PhoneOrgFields, PhoneLeadFields {
  id: string;
  title: string;
  status: ThreadStatus;
  preview: string;
  updatedAt: string;
  agent: AgentKind;
  /** Which ACP harness when `agent` is `acp`. */
  acpHarness?: AcpHarnessId;
  /** Set when this chat has a pull request. The phone paints the desktop PR pill from these. */
  prUrl?: string;
  prNumber?: string;
  prStatus?: string;
  attention?: Attention; // the row's word and dot (board/attention.ts)
  proof?: boolean; // Needs you for an unmet Done-when: the phone opens the chat on Proof
  /** That row's verdict: the misses it lists, and `at` for its two actions (the `done-when` op). */
  doneWhen?: { at: string; misses: string[] };
  /** Needs input or failed: the row sits in Needs you. Not a reported wake. */
  needsYou?: boolean;
  /** An orchestration chat, so a Needs you row can say so. */
  orchestrator?: boolean;
  blockedReason?: string;
  /** ask_user choices. Present only when the row can answer without opening the chat. */
  ask?: PhoneListAsk;
  /** Allow / Deny payload. Same view the open chat's permission bar uses. */
  permission?: PhonePermissionView;
  /** Plan approval. Approve sends `text` and turns plan mode off. */
  plan?: PhoneListPlan;
  /** Artifact acknowledge or schema form (needs_decision). The row clears it without opening the chat. */
  decision?: PhoneListDecision;
  /** Needs you only: worktree path of the latest turn's last tool image. Fetched over E2E `media`. */
  turnImage?: string;
  lastError?: string; // why the last turn stopped, only while the chat is in error
}

export interface PhoneChatMessage extends PhoneMcpAppsField {
  role: 'user' | 'agent';
  text: string;
  /** Set on the in-progress answer while a turn is still running. */
  streaming?: boolean;
}

export { clip, phoneVisibleText, phonePreviewText };

export type PhonePlace =
  | { kind: 'orchestration' }
  | { kind: 'project'; repoPath: string; worktree: string };

export interface PhoneOpened {
  chat: PhoneChatSummary;
  messages: PhoneChatMessage[];
  place?: PhonePlace;
  /** Composer chips for this chat: agent, effort, plan, and autonomy. */
  options?: PhoneComposerOptions;
  permission?: PhonePermissionView | null;
}

/** Same knobs as the desktop composer and create modal. */
export interface PhoneComposerOptions {
  agent: AgentKind;
  /** Set when `agent` is `acp`. */
  acpHarness?: AcpHarnessId | null;
  model: string | null;
  effort: ThinkingEffort;
  fast: boolean;
  planMode: boolean;
  autonomy: Autonomy;
}

/** Photo, camera shot, or downloaded file. Bytes are base64. */
export interface PhoneFile {
  name: string;
  dataBase64: string;
}

/** Issue chip, same as desktop Link issue. */
export interface PhoneIssueLink {
  ref: string;
  title: string;
  url?: string;
}

export interface PhoneSourceRow {
  ref: string;
  title: string;
  url?: string;
}

export interface PhoneSources {
  prs: PhoneSourceRow[];
  branches: PhoneSourceRow[];
  issues: PhoneSourceRow[];
  warnings?: string[];
}

export interface PhoneModelRow {
  id: string;
  label: string;
}

const AGENT_KINDS = new Set<AgentKind>(['claude', 'codex', 'opencode', 'brightsy', 'cursor', 'acp']);

const MAX_PHONE_FILES = 8;
const MAX_PHONE_FILE_CHARS = Math.ceil((8 * 1024 * 1024 * 4) / 3);
const MAX_PHONE_FILES_CHARS = Math.ceil((20 * 1024 * 1024 * 4) / 3);
const MAX_DICTATION_CHARS = Math.ceil((12 * 1024 * 1024 * 4) / 3);

/** Archived chat as Settings → History shows it: where it lived, which agent, and the checkout name. */
export interface PhoneHistoryChat {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
  where: string;
  agent: string;
  acpHarness?: AcpHarnessId;
  workspace?: string;
}

export interface PhoneHistoryPage {
  chats: PhoneHistoryChat[];
  /** Matching archived chats, including ones not on this page. */
  total: number;
  /** Pass back as `after` to load the following page. */
  next?: string;
}

/** Fields shared by a prompt and by creating a chat that starts with a message. */
export interface PhoneDraft {
  agent?: AgentKind;
  acpHarness?: AcpHarnessId | null;
  model?: string | null;
  effort?: ThinkingEffort;
  fast?: boolean;
  planMode?: boolean;
  autonomy?: Autonomy;
  files?: PhoneFile[];
  links?: PhoneIssueLink[];
  refs?: PhoneCodeRef[];
  prompt?: string;
}

export type PhoneControlRequest =
  | { op: 'list' }
  | { op: 'history'; query?: string; after?: string }
  | { op: 'sources'; repoPath: string; query?: string }
  | { op: 'models'; agent: AgentKind }
  | { op: 'dictate'; id: string; audioBase64: string }
  | ({ op: 'options'; chatId: string } & PhoneDraft)
  | ({ op: 'create'; where: 'orchestration'; goal?: string } & PhoneDraft)
  | ({ op: 'create'; where: 'worktree'; chatId: string } & PhoneDraft)
  | ({
      op: 'create';
      where: 'project';
      repoPath: string;
      sourceType?: 'branch' | 'pr' | 'ticket';
      sourceRef?: string;
      title?: string;
      cowboy?: boolean;
      /** Needs you opens an existing PR checkout instead of making a second one. */
      reuseExisting?: boolean;
      /** Where: Cloud (self-hosted-cloud.md §9.4): on the cloud host, from the pushed branch. */
      host?: 'cloud';
    } & PhoneDraft)
  | { op: 'open'; chatId: string }
  | { op: 'archive'; chatId: string }
  | { op: 'restore'; chatId: string }
  /** `sendId`: the phone wants a `received` ack once this Mac has the prompt (Proof's Sending… state). */
  | ({ op: 'prompt'; chatId: string; text: string; sendId?: string } & PhoneDraft)
  | { op: 'stop'; chatId: string }
  | { op: 'review'; chatId: string }
  | { op: 'proof'; chatId: string }
  /** Needs you's answer to an unmet Done-when (`answerDoneWhen`). */
  | { op: 'done-when'; chatId: string; choice: DoneWhenChoice; at?: string }
  | { op: 'header'; chatId: string }
  | { op: 'git'; chatId: string; action: PhoneHeaderGitAction }
  | PhonePaneRequest
  | { op: 'open-file'; chatId: string; path: string; startLine?: number; endLine?: number; view?: 'diff'; scope?: PhoneChangeScope; commitSha?: string }
  | PhoneOpenArtifact
  | { op: 'media'; chatId: string; path: string } | PhoneMcpUiRequest;

/** The workspace's one pull request label (`prLabel`). Older phone builds ignore an id they do not know. */
export interface PhoneWorktreeBadge {
  id: PrLabelId;
  label: string;
  title: string;
}

export interface PhoneWorktree {
  label: string;
  workspace?: string;
  chats: PhoneChatSummary[];
  tags?: string[]; // shared labels; omitted when the workspace has none
  badge?: PhoneWorktreeBadge;
  blockedBy?: string[]; // source-ticket blockers; omitted when the ticket is clear
}

export interface PhoneProject {
  name: string;
  path: string;
  worktrees: PhoneWorktree[];
}

/** Desktop left sidebar: orchestration chats, then projects and their worktrees. */
export interface PhoneSidebar {
  orchestration: PhoneChatSummary[];
  projects: PhoneProject[];
  /** Account settings for a new orchestration chat and a new worktree agent. */
  defaults?: PhoneAccountDefaults;
  /** Open PRs waiting on this person's review (`list_prs` queue=mine). Present after the first poll, even when empty. */
  reviews?: PhoneReviewPr[];
  reviewsError?: string;
  reviewsReady?: boolean;
  /** This Mac marks the Lead row (`phone-lead.ts`), so a list without one means no Lead yet. */
  leadSupported?: true;
}

export type PhoneControlReply =
  | ({ op: 'sidebar' } & PhoneSidebar)
  | {
      op: 'history';
      chats: PhoneHistoryChat[];
      total: number;
      next?: string;
      query?: string;
      after?: string;
    }
  | { op: 'restored'; chatId: string }
  | ({ op: 'opened'; refresh?: true } & PhoneOpened)
  | ({ op: 'sources'; repoPath: string; query?: string } & PhoneSources)
  | { op: 'models'; agent: AgentKind; models: PhoneModelRow[] }
  | { op: 'dictated'; id: string; text: string }
  | ({ op: 'options'; chatId: string } & PhoneComposerOptions)
  | { op: 'assistant'; chatId: string; text: string; apps?: Array<{ id: string; tool: string }>; images?: string[] }
  | PhoneMcpUiReply
  | { op: 'stream'; chatId: string; text: string; activity: string }
  | { op: 'ask'; chatId: string; text: string; questions: RemoteAskQuestion[] }
  | { op: 'permission'; chatId: string; prompt: PhonePermissionView | null }
  | { op: 'stopped'; chatId: string }
  | { op: 'received'; chatId: string; sendId: string }
  | { op: 'media'; chatId: string; path: string; dataUrl?: string; missing?: boolean }
  | PhoneShownReply
  | PhonePaneReply
  | PhoneProofReply
  | PhoneCloudReply
  | ({ op: 'header'; chatId: string } & PhoneHeader)
  | { op: 'error'; message: string; chatId?: string }
  /** Where: Cloud: the cloud host made it (§9.4). Older phones ignore it. */
  | { op: 'cloud-created'; workspaceId: string };

export function encodePhoneControl(payload: PhoneControlRequest | PhoneControlReply): string {
  return PHONE_CONTROL_PREFIX + JSON.stringify(payload);
}

/** Null when this is an ordinary prompt. `invalid` when the prefix is present but the body is not a command. */
export function takePhoneControl(text: string): PhoneControlRequest | 'invalid' | null {
  if (!text.startsWith(PHONE_CONTROL_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(PHONE_CONTROL_PREFIX.length));
  } catch {
    return 'invalid';
  }
  return parsePhoneControl(parsed);
}

function parsePhoneControl(value: unknown): PhoneControlRequest | 'invalid' {
  if (!value || typeof value !== 'object') return 'invalid';
  const op = (value as { op?: unknown }).op;
  if (op === 'list') return { op: 'list' };
  if (op === 'history') {
    const query = textField(value, 'query');
    const after = textField(value, 'after');
    return { op: 'history', ...(query ? { query } : {}), ...(after ? { after } : {}) };
  }
  if (op === 'sources') {
    const repoPath = textField(value, 'repoPath');
    if (!repoPath || !isProjectPath(repoPath)) return 'invalid';
    const query = textField(value, 'query');
    return { op: 'sources', repoPath, ...(query ? { query } : {}) };
  }
  if (op === 'models') {
    const agent = agentField(value);
    if (!agent) return 'invalid';
    return { op: 'models', agent };
  }
  if (op === 'dictate') {
    const id = textField(value, 'id');
    const audioBase64 = base64Field(value, 'audioBase64');
    if (!id || !audioBase64 || audioBase64.length > MAX_DICTATION_CHARS) return 'invalid';
    return { op: 'dictate', id, audioBase64 };
  }
  if (op === 'create') return parsePhoneCreate(value);
  const chatId = typeof (value as { chatId?: unknown }).chatId === 'string'
    ? (value as { chatId: string }).chatId.trim()
    : '';
  if (!chatId) return 'invalid';
  if (op === 'open' || op === 'archive' || op === 'restore' || op === 'stop' || op === 'review' || op === 'header' || op === 'proof') {
    return { op, chatId };
  }
  if (op === 'done-when') {
    const choice = textField(value, 'choice');
    if (choice !== 'send-back' && choice !== 'accept') return 'invalid';
    const at = textField(value, 'at');
    return { op, chatId, choice, ...(at ? { at } : {}) };
  }
  if (op === 'git') {
    const action = textField(value, 'action');
    if (!PHONE_HEADER_GIT_ACTIONS.includes(action as PhoneHeaderGitAction)) return 'invalid';
    return { op: 'git', chatId, action: action as PhoneHeaderGitAction };
  }
  if (op === 'pane') return parsePhonePane(value, chatId);
  if (op === 'open-artifact') return parseOpenArtifact(value, chatId); if (op === 'mcp-ui' || op === 'mcp-ui-call' || op === 'mcp-ui-read' || op === 'mcp-ui-context') return parsePhoneMcpUi(value, op, chatId);
  if (op === 'open-file' || op === 'media') {
    const path = textField(value, 'path');
    if (!path || path.length > 2000) return 'invalid';
    if (op === 'media') return { op, chatId, path };
    const startLine = lineField(value, 'startLine');
    const endLine = lineField(value, 'endLine');
    const view = textField(value, 'view') === 'diff' ? 'diff' : undefined;
    const scope = phoneChangeScope((value as { scope?: unknown }).scope);
    const commitSha = phoneCommitSha((value as { commitSha?: unknown }).commitSha);
    return {
      op,
      chatId,
      path,
      ...(startLine != null ? { startLine } : {}),
      ...(endLine != null ? { endLine } : {}),
      ...(view ? { view } : {}),
      ...(view && scope ? { scope } : {}),
      ...(view && scope === 'commits' && commitSha ? { commitSha } : {}),
    };
  }
  const draft = parsePhoneDraft(value);
  if (draft === 'invalid') return 'invalid';
  if (op === 'options') return { op: 'options', chatId, ...draft };
  if (op === 'prompt') {
    const text = typeof (value as { text?: unknown }).text === 'string'
      ? (value as { text: string }).text.trim()
      : '';
    const hasPayload = Boolean(text || draft.files?.length || draft.links?.length || draft.refs?.length);
    if (!hasPayload) return 'invalid';
    const sendId = textField(value, 'sendId').slice(0, 100);
    return { op: 'prompt', chatId, text, ...(sendId ? { sendId } : {}), ...draft };
  }
  return 'invalid';
}

function textField(value: object, key: string): string {
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function lineField(value: object, key: string): number | undefined {
  const raw = (value as Record<string, unknown>)[key];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1_000_000) return undefined;
  return raw;
}

function agentField(value: object): AgentKind | undefined {
  const agent = textField(value, 'agent');
  if (!agent) return undefined;
  return AGENT_KINDS.has(agent as AgentKind) ? (agent as AgentKind) : undefined;
}

function base64Field(value: object, key: string): string {
  const raw = (value as Record<string, unknown>)[key];
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s/g, '');
}

function parsePhoneDraft(value: object): PhoneDraft | 'invalid' {
  const draft: PhoneDraft = {};
  if (textField(value, 'agent')) {
    const agent = agentField(value);
    if (!agent) return 'invalid';
    draft.agent = agent;
  }
  if ('acpHarness' in value) {
    const harness = (value as { acpHarness?: unknown }).acpHarness;
    if (harness === null || harness === '') draft.acpHarness = null;
    else if (isAcpHarnessId(harness)) draft.acpHarness = harness;
    else return 'invalid';
  }
  if ('model' in value) {
    const model = (value as { model?: unknown }).model;
    if (model === null || model === '') draft.model = null;
    else if (typeof model === 'string') draft.model = model.trim().slice(0, 200);
    else return 'invalid';
  }
  if ('effort' in value && (value as { effort?: unknown }).effort != null) {
    const effort = (value as { effort?: unknown }).effort;
    if (!isThinkingEffort(effort)) return 'invalid';
    draft.effort = effort;
  }
  if ('fast' in value) {
    const fast = (value as { fast?: unknown }).fast;
    if (typeof fast !== 'boolean') return 'invalid';
    draft.fast = fast;
  }
  if ('planMode' in value) {
    const planMode = (value as { planMode?: unknown }).planMode;
    if (typeof planMode !== 'boolean') return 'invalid';
    draft.planMode = planMode;
  }
  if ('autonomy' in value && (value as { autonomy?: unknown }).autonomy != null) {
    const autonomy = (value as { autonomy?: unknown }).autonomy;
    if (autonomy !== 'default' && autonomy !== 'full') return 'invalid';
    draft.autonomy = autonomy;
  }
  const files = parsePhoneFiles((value as { files?: unknown }).files);
  if (files === 'invalid') return 'invalid';
  if (files.length) draft.files = files;
  const links = parsePhoneLinks((value as { links?: unknown }).links);
  if (links === 'invalid') return 'invalid';
  if (links.length) draft.links = links;
  const refs = parsePhoneCodeRefs((value as { refs?: unknown }).refs);
  if (refs === 'invalid') return 'invalid';
  if (refs.length) draft.refs = refs;
  const prompt = textField(value, 'prompt');
  if (prompt) draft.prompt = prompt.slice(0, 20_000);
  return draft;
}

function parsePhoneFiles(value: unknown): PhoneFile[] | 'invalid' {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_PHONE_FILES) return 'invalid';
  const files: PhoneFile[] = [];
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object') return 'invalid';
    const name = (textField(item, 'name').replace(/[/\\]/g, '_') || 'file').slice(0, 180);
    const dataBase64 = base64Field(item, 'dataBase64');
    if (!dataBase64 || !/^[A-Za-z0-9+/=]+$/.test(dataBase64)) return 'invalid';
    if (dataBase64.length > MAX_PHONE_FILE_CHARS) return 'invalid';
    total += dataBase64.length;
    if (total > MAX_PHONE_FILES_CHARS) return 'invalid';
    files.push({ name, dataBase64 });
  }
  return files;
}

function parsePhoneLinks(value: unknown): PhoneIssueLink[] | 'invalid' {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 8) return 'invalid';
  const links: PhoneIssueLink[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return 'invalid';
    const ref = textField(item, 'ref').slice(0, 80);
    if (!ref) return 'invalid';
    const title = (textField(item, 'title') || ref).slice(0, 200);
    const url = textField(item, 'url').slice(0, 500);
    links.push({ ref, title, ...(url ? { url } : {}) });
  }
  return links;
}

/** `{ op: 'create' }` stays an orchestration agent. Project rows name their target. */
function parsePhoneCreate(value: object): PhoneControlRequest | 'invalid' {
  const draft = parsePhoneDraft(value);
  if (draft === 'invalid') return 'invalid';
  const goal = textField(value, 'goal') || draft.prompt || '';
  const where = (value as { where?: unknown }).where;
  if (where == null || where === 'orchestration') {
    return {
      op: 'create',
      where: 'orchestration',
      ...draft,
      ...(goal ? { goal, prompt: goal } : {}),
    };
  }
  if (where === 'worktree') {
    const chatId = textField(value, 'chatId');
    if (!chatId) return 'invalid';
    return { op: 'create', where: 'worktree', chatId, ...draft };
  }
  if (where === 'project') {
    const repoPath = textField(value, 'repoPath');
    if (!repoPath || !isProjectPath(repoPath)) return 'invalid';
    const sourceRaw = textField(value, 'sourceType');
    let sourceType: 'branch' | 'pr' | 'ticket' | undefined;
    if (sourceRaw === 'branch' || sourceRaw === 'pr' || sourceRaw === 'ticket') sourceType = sourceRaw;
    else if (sourceRaw) return 'invalid';
    const sourceRef = textField(value, 'sourceRef');
    if ((sourceType === 'pr' || sourceType === 'ticket') && !sourceRef) return 'invalid';
    const title = textField(value, 'title').slice(0, 200);
    const cowboy = (value as { cowboy?: unknown }).cowboy === true;
    const reuseExisting = (value as { reuseExisting?: unknown }).reuseExisting === true;
    const cloud = (value as { host?: unknown }).host === 'cloud';
    if (cloud && cowboy) return 'invalid';
    return {
      op: 'create',
      where: 'project',
      repoPath,
      ...(cloud ? { host: 'cloud' as const } : {}),
      ...draft,
      ...(sourceType ? { sourceType } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(title ? { title } : {}),
      ...(cowboy ? { cowboy: true } : {}),
      ...(reuseExisting ? { reuseExisting: true } : {}),
    };
  }
  return 'invalid';
}

/** Reason plus the payload a Needs you row can answer without `op: 'open'`. */
function needsYouFields(thread: Thread, prOwner: boolean): Pick<PhoneChatSummary, 'attention' | 'proof' | 'doneWhen' | 'needsYou' | 'blockedReason' | 'ask' | 'permission' | 'plan' | 'decision' | 'turnImage'> {
  const { attention, cause, reason } = chatAttentionSeen(thread, { reviewRequested: phoneReviewChatIds().has(thread.id), prOwner });
  if (cause === 'done_when') {
    const { at, misses } = thread.completionCheck!;
    return { attention, needsYou: true, blockedReason: reason, proof: true, doneWhen: { at, misses } };
  }
  if (attention === 'failed') return { attention, needsYou: true, blockedReason: reason };
  const block = attention === 'needs_input' ? personNeedsYouBlock(thread) : null;
  if (!block) return { attention };
  const turnImage = latestTurnImagePath(thread.messages, thread.worktreePath);
  const base = { attention, needsYou: true as const, blockedReason: block.reason, ...(turnImage ? { turnImage } : {}) };
  if (block.source === 'decision' && block.decision) {
    return { ...base, decision: phoneListDecision(block.decision) };
  }
  if (block.source === 'permission') {
    const permission = permissionViewFromBlock(block);
    return permission ? { ...base, permission } : base;
  }
  if (block.source === 'plan') {
    return { ...base, plan: { text: phonePlanApproveText() } };
  }
  if (block.source === 'ask_user') {
    const pending = latestPendingPlanQuestions({
      messages: thread.messages,
      agentBlock: thread.agentBlock,
      dismissedQuestionSignature: thread.dismissedQuestionSignature,
      status: thread.status,
    });
    if (!pending?.questions.length) return base;
    return { ...base, ask: phoneListAsk(pending.questions) };
  }
  return base;
}

function summarize(thread: Thread, viewer?: PhoneHeaderViewer, /** failing CI belongs to a sibling (`prNonOwnerIds`) */ nonOwners: ReadonlySet<string> = prNonOwnerIds(listThreads())): PhoneChatSummary {
  const pr = phonePrPill(thread, viewer ?? phoneHeaderViewer(thread));
  return {
    id: thread.id,
    title: thread.title?.trim() || 'Untitled',
    status: thread.status,
    preview: previewOf(thread),
    updatedAt: thread.updatedAt,
    agent: thread.agent,
    ...(thread.agent === 'acp'
      ? { acpHarness: isAcpHarnessId(thread.acpHarness) ? thread.acpHarness : ('gemini' as const) }
      : {}),
    ...(pr?.url ? { prUrl: pr.url } : {}),
    ...(pr?.number ? { prNumber: pr.number } : {}),
    ...(pr?.status ? { prStatus: pr.status } : {}),
    ...needsYouFields(thread, !nonOwners.has(thread.id)),
    ...(isGlobalThread(thread) ? { orchestrator: true } : {}),
    ...lastErrorField(thread),
  };
}

function repoName(repoPath: string): string {
  return repoPath.replace(/\/$/, '').split('/').pop() || repoPath;
}

function isProjectPath(path: string): boolean {
  if (!path || path === '/' || path === '.') return false;
  return !isGlobalThread({ repoPath: path });
}

/** Global orchestration chats in org-tree order (`phone-org-rows.ts`), the Lead first (`phone-lead.ts`). */
export function listPhoneChats(threads: readonly Thread[] = listThreads({ includeArchived: true })): PhoneChatSummary[] {
  const nonOwners = prNonOwnerIds(threads);
  return phoneLeadOrgRows(threads).map(({ thread, ...org }) => ({ ...summarize(thread, undefined, nonOwners), ...org }));
}

/** Same two sections as the desktop sidebar. */
export function listPhoneSidebar(viewerLogin = phoneViewerLogin()): PhoneSidebar {
  const settings = loadAppSettings();
  const everything = listThreads({ includeArchived: true });
  const threads = everything.filter((t) => t.status !== 'archived');
  const nonOwners = prNonOwnerIds(threads);
  const byRepo = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (!isProjectPath(thread.repoPath) || isRemovedWorkspace(thread.repoPath)) continue;
    const list = byRepo.get(thread.repoPath) ?? [];
    list.push(thread);
    byRepo.set(thread.repoPath, list);
  }
  for (const workspace of listWorkspaces()) {
    if (!isProjectPath(workspace.path) || byRepo.has(workspace.path)) continue;
    byRepo.set(workspace.path, []);
  }
  const projects = [...byRepo.entries()]
    .sort(([a], [b]) => repoName(a).localeCompare(repoName(b)))
    .map(([path, repoThreads]) => ({
      name: repoName(path),
      path,
      worktrees: groupHomeBoardWorktrees(repoThreads).map((group) => {
        const tags = workspaceTagsFromGroup(group);
        // Same ladder as the desktop sidebar, Closed included (a closed PR is off the Board).
        const reviewRequested = group.some((t) => phoneReviewChatIds().has(t.id));
        const viewer = { login: viewerLogin, reviewLabel: resolveProjectReviewLabel(settings, path), reviewRequested };
        const badge = classifyWorktreeListBadges(group, viewerLogin, viewer.reviewLabel, { closed: true, reviewRequested })[0];
        const blockedBy = issueBlockedByIds(group);
        return {
          ...workspaceRowLabel(group),
          chats: group.map((chat) => summarize(chat, viewer, nonOwners)),
          ...(tags.length > 0 ? { tags } : {}),
          ...(blockedBy.length > 0 ? { blockedBy } : {}),
          ...(badge ? { badge: { id: badge.id, label: badge.label, title: badge.title } } : {}),
        };
      }),
    }));
  const orchestration = listPhoneChats(everything);
  // Review rows follow label precedence (`needsYouReviewRows`): a chat already in Needs you is not listed twice.
  const listed = new Set([...orchestration, ...projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats))].filter((c) => c.needsYou).map((c) => c.id));
  const reviewFields = phoneReviewPrFields();
  const reviews = reviewFields.reviews && needsYouReviewRows(reviewFields.reviews, threads, listed).map(({ label: _label, ...pr }) => pr);
  return { orchestration, projects, leadSupported: true, defaults: phoneAccountDefaults(), ...reviewFields, ...(reviews ? { reviews } : {}) };
}

export { listPhoneHistory } from './phone-history.js';
export {
  archivePhoneChat,
  createPhoneChat,
  createPhoneOrchestration,
  createPhoneProjectWorktree,
  createPhoneWorktreeAgent,
  listPhoneModels,
} from './phone-create.js';
export type { PhoneProjectCreate } from './phone-create.js';

function matchPhoneThread(chatId: string): Thread | null {
  const id = chatId.trim();
  if (!id) return null;
  const exact = readThread(id);
  if (exact) return exact;
  const match = findThreadByRef(id);
  if (!match) return null;
  if (match.id !== id && !match.id.startsWith(id)) return null;
  return match;
}

function visiblePhoneThread(thread: Thread): boolean {
  return isGlobalThread(thread) || isProjectPath(thread.repoPath);
}

/** Full id or `sideboard://chat/` prefix, including archived chats. */
export function findPhoneChat(chatId: string): Thread | null {
  const thread = matchPhoneThread(chatId);
  return thread && visiblePhoneThread(thread) ? thread : null;
}

export function readPhoneThread(chatId: string): Thread | null {
  const thread = findPhoneChat(chatId);
  return thread && thread.status !== 'archived' ? thread : null;
}

export function phoneComposerOptions(thread: Thread): PhoneComposerOptions {
  return {
    agent: thread.agent,
    ...(thread.agent === 'acp'
      ? { acpHarness: isAcpHarnessId(thread.acpHarness) ? thread.acpHarness : ('gemini' as const) }
      : {}),
    model: thread.model ?? null,
    effort: thread.effort,
    fast: Boolean(thread.fast),
    planMode: Boolean(thread.planMode),
    autonomy: thread.autonomy ?? 'default',
  };
}

export function phoneTurnAttachments(draft: {
  files?: PhoneFile[];
  links?: PhoneIssueLink[];
}): ThreadAttachment[] {
  const links = (draft.links ?? []).map((link) => ({
    id: randomUUID(),
    name: link.ref,
    kind: 'issue' as const,
    content: [`Linked issue: ${link.ref} — ${link.title}`, link.url ? `URL: ${link.url}` : null]
      .filter(Boolean)
      .join('\n'),
  }));
  const files = (draft.files ?? []).map((file) => ({
    id: randomUUID(),
    name: file.name,
    kind: 'file' as const,
    previewDataUrl: `data:application/octet-stream;base64,${file.dataBase64}`,
    content: `File attached: ${file.name}`,
  }));
  return [...links, ...files];
}

export function openedFrom(thread: Thread, place: PhonePlace): PhoneOpened {
  const fresh = readThread(thread.id) ?? thread;
  return {
    // An orchestration chat opens as its list row (org nesting, Lead mark), so the phone has nothing to carry over.
    chat: (isGlobalThread(fresh) && listPhoneChats().find((row) => row.id === fresh.id)) || summarize(fresh),
    messages: listPhoneMessages(fresh),
    place,
    options: phoneComposerOptions(fresh),
  };
}

export function openPhoneChat(chatId: string): PhoneOpened | null {
  const found = readPhoneThread(chatId);
  if (!found) return null;
  const thread = phoneChainTip(found);
  const place: PhonePlace = isGlobalThread(thread)
    ? { kind: 'orchestration' }
    : projectPlace(thread);
  return openedFrom(thread, place);
}

function sameRepoPath(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

export function projectPlace(thread: Thread): PhonePlace {
  const group = threadsSharingWorktree(thread.worktreePath);
  return {
    kind: 'project',
    repoPath: thread.repoPath,
    worktree: worktreeAnchorLabel(group.length > 0 ? group : [thread]).title,
  };
}

export function assertKnownProject(repoPath: string): string {
  const path = repoPath.trim();
  if (!isProjectPath(path)) throw new Error('Pick a project on this Mac.');
  const known =
    listWorkspaces().some((workspace) => sameRepoPath(workspace.path, path)) ||
    listThreads().some(
      (thread) => thread.status !== 'archived' && sameRepoPath(thread.repoPath, path),
    );
  if (!known) throw new Error('That project is not on this Mac.');
  return path;
}
