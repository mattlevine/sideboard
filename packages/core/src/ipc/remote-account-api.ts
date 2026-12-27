import type { CloudMcpPolicyChange, CloudMcpPolicyView } from '../cloud/mcp-item.js';
import type { PolicyConfirmation } from '../cloud/mcp-policy-widen.js';
import type { RemoteAccountMac } from '../relay/account-login.js';
import type { CloudHostRow } from '../relay/cloud-protocol.js';
import type { CloudCandidate, CloudStackView, MacCloudStatus } from '../cloud/mac-agent.js';
import type { CloudGithub } from '../cloud/client/github-app.js';
import type { CloudSignIns } from '../cloud/client/sign-in.js';
import type { SignInService } from '../cloud/sign-in.js';
import type { PublicAppSettings } from '../store/app-settings.js';

/** Macs registered on the signed-in relay account. */
export interface RemoteAccountIpc {
  /** `thisMac` marks the computer running Sideboard. */
  listRemoteAccountMacs(): Promise<Array<RemoteAccountMac & { thisMac: boolean }>>;
  /** Forgetting this Mac also signs out. */
  forgetRemoteAccountMac(deviceId: string): Promise<PublicAppSettings>;
  /** The account's cloud host, if one is deployed (self-hosted-cloud.md §5.1). Read-only here. */
  listRemoteCloudHosts(): Promise<CloudHostRow[]>;
  /** This Mac's client role for its cloud host: the Needs you view, lock results. */
  getCloudStatus(): Promise<MacCloudStatus | null>;
  /** F11: stop fencing a paused checkout; false when the cloud already leads it. */
  keepWorkingHere(worktreePath: string): Promise<boolean>;
  /** F11: stop the cloud's turns in a checkout and bring its work back now. */
  moveHereNow(worktreePath: string): Promise<void>;
  /** F11: paths a return held back: release them into the checkout, or keep this Mac's versions and hide the card. */
  releaseReturned(worktreePath: string): Promise<void>;
  dismissReturned(worktreePath: string): Promise<void>;
  onCloudChanged(listener: (status: MacCloudStatus) => void): () => void;
  /** Settings → Environment keys that can go to the cloud. Names only, never values. */
  listCloudCandidates(): Promise<CloudCandidate[]>;
  /** Approve your cloud host and push the chosen items once. Refused unless the key matched. */
  /** `cloudOnly`: the ids the person marked as separate keys used only in the cloud (§2.5). */
  approveCloudHost(ids: string[], cloudOnly?: string[]): Promise<{ ok: boolean; message: string }>;
  /** S3: the person's Allow or Deny for an `mcp-write` ask, signed with this Mac's cloud key. */
  answerCloudMcpAsk(askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }>;
  /** S4: the GitHub Apps the cloud host holds and the repos none of them reaches, or `supported: false` from an older host. Null with no session. */
  getCloudGithubApp(): Promise<CloudGithub | null>;
  /** Open GitHub's app manifest flow in the browser for that account or organization; resolves when the app is on the cloud host. */
  createCloudGithubApp(owner?: string): Promise<{ ok: boolean; message: string }>;
  removeCloudGithubApp(owner: string): Promise<{ ok: boolean; message: string }>;
  /** SL2: which subscriptions the cloud host holds a sign-in for (§22), or `supported: false` from an older host. Never a credential. Null with no session. */
  getCloudSignIns(): Promise<CloudSignIns | null>;
  /** A pasted `claude setup-token`, handed to the cloud host and saved nowhere on this Mac. */
  addCloudClaudeSignIn(token: string): Promise<{ ok: boolean; message: string }>;
  /** ChatGPT for the cloud (§24.2): `codex login` in a browser on this Mac, in a home of its own, handed to the host. */
  addCloudCodexSignIn(): Promise<{ ok: boolean; message: string }>;
  cancelCloudCodexSignIn(): Promise<void>;
  /** The fallback: the cloud host shows a code to enter on OpenAI’s page. */
  addCloudCodexDeviceCode(): Promise<{ ok: boolean; message: string }>;
  /** The signed revocation: the host drops the sign-in and ends that harness's launches. */
  revokeCloudSignIn(service: SignInService, version: number): Promise<'revoked-on-host' | 'recorded-on-relay' | 'not-recorded'>;
  /** S3, preview only: Settings → Cloud's MCP policy (servers, tool lists, marks, project modes), and one change to it. */
  getCloudMcpPolicy(): Promise<CloudMcpPolicyView | null>;
  /** §23: share one server (its cloud sign-in if it has one), stop waiting for that sign-in, or dismiss the one-time notice. */
  shareCloudMcp(serverId: string): Promise<void>;
  skipCloudMcpSignIn(serverId: string): Promise<void>;
  ackCloudMcpNotice(): Promise<void>;
  /** Applied only when `confirmed` names exactly what the change widens against the host's current policy version (checked in main). */
  setCloudMcpPolicy(change: CloudMcpPolicyChange, confirmed: PolicyConfirmation): Promise<{ ok: boolean; message: string; review?: true }>;
  /** Phones and Macs on the cloud host's client list, with Remove for a lost one. */
  listCloudClients(): Promise<{ publicKey: string; label: string; owner: boolean; removed: boolean }[]>;
  removeCloudClient(publicKey: string): Promise<void>;
  /** Pushed secrets (names) and the state of any revoke: three states, never merged. */
  listCloudSecrets(): Promise<{ id: string; key: string; project: string; version: number; revoke: 'revoked-on-host' | 'recorded-on-relay' | 'not-recorded' | null; cloudOnly: boolean }[]>;
  /** Confirm pushed keys are cloud-only (§2.5): until then preview withholds them from workspace launches. */
  confirmCloudOnly(ids: string[]): Promise<string[]>;
  revokeCloudSecret(id: string, version: number): Promise<'revoked-on-host' | 'recorded-on-relay' | 'not-recorded'>;
  /** After a revoke the host has: what to add about workspaces stopped for not answering; '' when all answered. */
  getCloudRevokeNote(id: string, version: number): Promise<string>;
  /** Settings → Cloud (read-only). Null when there is no stack.toml. */
  getCloudStack(): Promise<CloudStackView | null>;
  /** F12: Settings → Cloud → Your chats. Null with no approved cloud host. */
  getCloudMirror(): Promise<import('../cloud/mac-mirror-wiring.js').CloudMirrorView | null>;
  /** Start copying (after the notice), stop and delete the copy, or keep a project on this Mac. */
  setCloudMirror(change: { start?: boolean; stop?: boolean; keep?: { path: string; kept: boolean }; seen?: string[] }): Promise<import('../cloud/mac-mirror-wiring.js').CloudMirrorView | null>;
  /** C2: the person has this chat open. Null for a chat of this Mac; for a cloud chat, its worktree is started if it waits. */
  openCloudChat(threadId: string): Promise<import('../cloud/cloud-led-worktree.js').CloudChatOpen>;
  /** A message the cloud did not get: send it again, or take it out of the chat. */
  settleCloudSend(threadId: string, opId: string, what: 'retry' | 'discard' | 'cancel'): Promise<void>;
  /** Where: Cloud (§9.4): a workspace on the cloud host from a pushed branch. Only the project, repo, branch and title leave this Mac. */
  createCloudWorkspace(input: { repoPath: string; sourceType: 'branch' | 'pr' | 'ticket'; sourceRef: string; title?: string; prompt?: string; agent?: string; acpHarness?: string | null; attachments?: number; autonomy?: 'default' | 'full'; planMode?: boolean }): Promise<{ ok: true; workspaceId: string; note?: string } | { ok: false; reason: string }>;
  /** The titles, documents and notes a cloud chat showed, read from the chat (§26.1). */
  readCloudShown(workspaceId: string, chatId: string, want: import('../cloud/mac-docs.js').CloudShownIds): Promise<import('../cloud/mac-docs.js').CloudShownText>;
  /** S2d: cloud workspace rows on the board, from the cloud host's journal. */
  listCloudRows(): Promise<import('../cloud/mac-rows.js').BoardRow[]>;
  answerCloudAsk(workspaceId: string, chatId: string, askId: string, answer: string | import('../cloud/turn-ask.js').TurnAnswer): Promise<{ ok: boolean; reason?: string }>;
  /** C10: send, or drop, a message the person left for this Mac that waited too long to run unasked. */
  decideCloudQueued(id: string, send: boolean): Promise<{ ok: boolean; message: string }>;
  /** C5: what a tap on a cloud agent's note would do here; null when it is not waiting. */
  previewCloudNote(workspaceId: string, noteId: string): Promise<import('../cloud/mac-note-wire.js').NotePreview | null>;
  /** C5: run its script, run this Mac's setup, or dismiss. `seen` is the preview that was tapped. */
  decideCloudNote(workspaceId: string, noteId: string, action: 'run' | 'setup' | 'dismiss', seen?: string): Promise<{ ok: boolean; message: string }>;
  /** C5: Run setup again in a cloud workspace. */
  runCloudSetup(workspaceId: string): Promise<{ ok: boolean; message: string }>;
  /** S3b: Settings → Cloud → Assistants (off by default), from the host's status. Null when the host is not connected. */
  getCloudAssistants(): Promise<import('../cloud/client/assistants.js').CloudAssistantsView | null>;
  /** On or off, the projects a consent proposes, the daily create limit. On is refused, with why, when revocation cannot be enforced. */
  setCloudAssistants(change: { on?: boolean; projects?: string[]; dailyCreates?: number }): Promise<{ ok: boolean; message: string }>;
  /** A `revoke-connector` entry: three states, never merged; "Revoked on your cloud host" only with the host's signed acknowledgement. */
  revokeCloudAssistant(grantId: string): Promise<'revoked-on-host' | 'recorded-on-relay' | 'not-recorded'>;
  /** Lock my cloud: two results, never merged. */
  lockMyCloud(): Promise<MacCloudStatus['lock']>;
}
