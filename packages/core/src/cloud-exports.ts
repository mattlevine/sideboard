/**
 * Self-hosted cloud stack exports (docs/system/self-hosted-cloud.md), kept out
 * of `index.ts` so that barrel stays under the line cap.
 */
export {
  enrollRemoteCloudHost,
  forgetRemoteCloudHost,
  listRemoteCloudHosts,
  relayCloudFeatures,
} from './relay/cloud-http.js';
export { CLOUD_RELAY_FEATURES } from './relay/cloud-protocol.js';
export type { CloudHostRow } from './relay/cloud-protocol.js';
export { startCloudHostFromEnv } from './cloud/host/serve-cloud.js';
export type { CloudServeHandle } from './cloud/host/serve-cloud.js';
export { MacCloudAgent } from './cloud/mac-agent.js';
export type { McpShare, McpShareView } from './cloud/mac-mcp-share.js';
export { setConnectionMacOnly, type ConnectionShare, type ConnectionShareView } from './cloud/mac-connectors.js';
export type { CloudAutomationApi, CloudKeyWarning, CloudRunsDraft, CloudRunsView } from './ipc/cloud-automation-types.js';
export type {
  CloudPromptApi,
  CloudPromptFile,
  CloudPromptPick,
  CloudPromptReview,
  CloudPromptState,
  CloudPromptView,
} from './ipc/cloud-prompt-types.js';
export type { InventoryAnswers } from './cloud/automation/inventory/asks.js';
export type { PreparedCloudRuns } from './cloud/automation/mac-grant.js';
export type { CloudResponderApi, CloudResponderView, ResponderDraft, ResponderKeyDraft, ResponderRequestDraft, ResponderToolDraft } from './ipc/cloud-responder-types.js';
export type { PreparedResponder } from './cloud/automation/mac-responder.js';
export type { AutomationLimits } from './cloud/automation/types.js';
export { cloudStackView } from './cloud/mac-agent.js';
export type { CloudCandidate, CloudMirrorChange, CloudMirrorView, CloudStackView, MacCloudStatus } from './cloud/mac-agent.js';
export type { CloudMcpAsk, CloudNotice } from './cloud/client/mcp-asks.js';
export type { CloudSignIns } from './cloud/client/sign-in.js';
export { isSignInService, signInItemId, type CloudSignInAsk, type CloudSignInView, type SignInService } from './cloud/sign-in.js';
export type { CloudMcpPolicyChange, CloudMcpPolicyView, McpToolList, McpToolMark, McpWriteMode } from './cloud/mcp-item.js';
export type { PolicyConfirmation } from './cloud/mcp-policy-widen.js';
export { setPhoneCloudEnroller } from './remote/phone-cloud.js';
export type { CloudApprovalView } from './cloud/client/approval-view.js';
export { deploy as cloudDeploy, finishBootstrap as cloudFinishBootstrap } from './cloud/cli/deploy.js';
export type { CloudCliDeps } from './cloud/cli/deploy.js';
export { upgrade as cloudUpgrade, compareReleases } from './cloud/cli/upgrade.js';
export { adoptMachineByHand as cloudAdoptMachine, recover as cloudRecover } from './cloud/cli/recover.js';
export { destroy as cloudDestroy, init as cloudInit, plan as cloudPlan, rotateVaultKey as cloudRotateVaultKey, status as cloudStatus, SPRITES_ORG_HOW } from './cloud/cli/manage.js';
export type { CloudStatus } from './cloud/cli/manage.js';
export { cloudRecords, type CloudRecords, type CloudRecordsStatus } from './cloud/cli/records.js';
export { FlyHttp } from './cloud/fly/fly-http.js';
export { resolveCloudHostImage, resolveWorkspaceImage } from './cloud/fly/images.js';
export { cloudRotateFlyToken, cloudWorkspacesStatus, FlyctlTokens } from './cloud/cli/workspaces.js';
export { readStackConfig, type StackConfigReadOptions } from './cloud/stack-config.js';
export { readMacCloudState } from './cloud/mac-state.js';
export { startEgressFromEnv, startGatewayFromEnv, startWorkspaceHostFromEnv } from './cloud/workspace/entry.js';
export { runSpritesSupervisor } from './cloud/workspace/sprites-supervisor.js';
export { realSpritesSys } from './cloud/workspace/sprites-sys.js';
export { rekey } from './cloud/workspace/rekey.js';
export { automationMain } from './cloud/workspace/automation-run.js';
export { runHandoffApply } from './cloud/workspace/handoff-apply.js';
export { runHandbackExport } from './cloud/workspace/handback-export.js';
export { runFolderMain } from './cloud/workspace/run-folder-job.js';
export { runSupervisor, supervisorOptionsFromEnv } from './cloud/workspace/supervisor.js';
export { createCloudFromDraft, createWorkspaceInCloud, setCloudWorkspaceCreator } from './cloud/cloud-create.js';
export { setCloudLeadSend } from './cloud/lead-wake.js';
export { setCloudGithubSetup, type GithubSetup } from './cloud/cloud-github-setup.js';
export type { CloudWorkspaceSpec } from './cloud/client/client-flows.js';
export { cloudSpecFor } from './mcp/create-cloud-workspace.js';
export type { CloudRow } from './cloud/workspace-rows.js';
export type { CloudNote, NotePreview } from './cloud/mac-note-wire.js';
export type { TurnAnswer, TurnAsk, TurnAskQuestion } from './cloud/turn-ask.js'; // F2
export { SpritesHttp, mintOrgToken } from './cloud/sprites/sprites-http.js';
export { SpritesHostFly, hostBundleImage, hostAccessDescription, orgSession } from './cloud/sprites/host-fly.js';
export { macBirthRecord } from './cloud/cli/sprites-mac.js';
export { macCloudDir } from './cloud/mac-state.js';
export type { SpritesApi } from './cloud/sprites/sprites-api.js';
/** S3b: assistants on the cloud host (Settings → Cloud → Assistants, consent and write asks in Needs you). */
export type { CloudAssistantsView, CloudConsentAsk, CloudWriteAsk } from './cloud/client/assistants.js';
export { setCloudChatAdopter, setCloudChatLister } from './cloud/cloud-adopt.js';
export { openCloudChat } from './cloud/cloud-led-worktree.js';
export { cancelCloudSend, discardCloudSend, refusedInAgentShell, retryCloudSend } from './cloud/cloud-led.js';
