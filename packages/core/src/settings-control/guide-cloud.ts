/**
 * The cloud preview guide and the Mac's view of the cloud it checks. Steps and
 * order follow docs/cloud-preview.md; commands follow
 * packages/cli/src/cloud-command.ts (deploy is human-only, so the person runs it).
 */
import { copyingOn } from '../cloud/mac-mirror-settings.js';
import { cloudStackView } from '../cloud/mac-stack-view.js';
import { macCloudDir, readMacCloudState } from '../cloud/mac-state.js';
import { readStackConfig } from '../cloud/stack-config.js';
import { CLOUD_PREVIEW_DOC, done, todo, type CloudSnapshot, type SetupGuide } from './guide-types.js';
import { settingsPaneLink } from './registry.js';

/** Steps and order follow docs/cloud-preview.md: stack file, deploy, approve and sign in, then a workspace. */
export const CLOUD_GUIDE: SetupGuide = {
  id: 'cloud-preview',
  title: 'Cloud workspaces (preview)',
  summary: `Run workspaces on a cloud host in the person's own Fly account. ${CLOUD_PREVIEW_DOC} has the details of each step (Fly login, Sprites, the workspace and host bundles, cost); this guide adds the checks.`,
  source: CLOUD_PREVIEW_DOC,
  steps: [
    {
      id: 'init',
      title: 'Write the stack file',
      how: `The person runs, in their terminal: sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org> (the Sprites org slug is in the Sprites dashboard). It writes ~/.sideboard/cloud/stack.toml and prints the plan and estimate. Before it: Fly login, and the workspace and host bundles (SIDEBOARD_SPRITES_BUNDLE, SIDEBOARD_SPRITES_HOST_BUNDLE; ${CLOUD_PREVIEW_DOC}).`,
      action: { kind: 'person', link: settingsPaneLink('cloud'), command: 'sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>' },
      check: (ctx) => (ctx.cloud()?.configured ? done('The stack file is written.') : todo('No stack file on this Mac yet.')),
    },
    {
      id: 'deploy',
      title: 'Deploy the cloud host',
      how: 'The person runs, in their own terminal (deploy is human-only; agents cannot run it): sideboard cloud deploy --workspaces. It prints a code and waits for the approval on this Mac.',
      action: { kind: 'person', link: settingsPaneLink('cloud'), command: 'sideboard cloud deploy --workspaces' },
      check: (ctx) => (ctx.cloud()?.deployed ? done('A cloud host is deployed.') : todo('No cloud host deployed from this Mac yet.')),
    },
    {
      id: 'approve',
      title: 'Approve the cloud host on this Mac',
      how: 'Needs you → Approve your cloud host, when the code matches. Then the person signs in under Settings → Cloud themselves: for Claude they run claude setup-token and paste what it prints under Claude; for Codex they press Sign in to ChatGPT. No turn starts until then, and no API key stands in. Never ask for a key or token in chat. Then the GitHub App, needed for any push and to read a private repo: call set_up_cloud_github (the person only presses Create and Install on GitHub) and check with get_cloud_github; or the person uses Settings → Cloud → GitHub. One App per repo owner.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) =>
        ctx.cloud()?.approved ? done('This Mac approved the cloud host.') : todo('Waiting for the person to approve the host on this Mac.'),
    },
    {
      id: 'copy-chats',
      title: 'Copy chats to the cloud',
      how: 'Once the host is approved, offer this: the phone can then read this Mac’s chats with the Mac off, and the cloud can continue a turn when the Mac sleeps. Say what goes: messages, tool output, session files, changed files and env files, secrets included; a project set to Keep on this Mac (Settings → Cloud) is never sent. When the person says yes, call set_setting with cloud.copyChats true; they confirm on the card. false stops it and deletes the copy. They can also press Start copying themselves.',
      action: { kind: 'setting', changes: [{ key: 'cloud.copyChats', value: true }] },
      optional: true,
      check: (ctx) => (ctx.cloud()?.copying ? done('Chats are copied to the cloud host.') : todo('Chats are not being copied to the cloud host.')),
    },
    {
      id: 'workspace',
      title: 'Create a cloud workspace',
      how: 'create_workspace with host "cloud", or the person picks New workspace → ⋯ → Where: Cloud. It starts from a pushed branch; a pull request starts from its head branch. Claude or Codex.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) => {
        const n = ctx.cloud()?.workspaces ?? 0;
        return n > 0 ? done(`${n} cloud workspace${n === 1 ? '' : 's'}.`) : todo('No cloud workspace yet.');
      },
    },
  ],
};

type LogLike = { kind: string };

/** The Mac's view of the cloud (~/.sideboard/cloud): never a value. */
export function cloudSnapshot(dir: string = macCloudDir()): CloudSnapshot | null {
  const config = readStackConfig(dir);
  if (!config) return null;
  const view = cloudStackView(dir);
  const state = readMacCloudState(dir);
  const log = (state.client.log ?? []) as unknown as LogLike[];
  const locked =
    log.some((e) => e.kind === 'lock') || Boolean((state.stack?.sprites as { lockedAt?: number } | undefined)?.lockedAt);
  const rows = state.client.rows ?? {};
  return {
    configured: true,
    deployed: Boolean(view?.code || view?.image),
    approved: Boolean(view?.approved),
    copying: state.ownerBound ? copyingOn(dir, state.ownerBound.entryId) : false,
    locked,
    workspaces: Object.values(rows).filter((r) => r.lifecycle === 'live').length,
  };
}
