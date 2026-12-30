/**
 * The cloud preview guide and the Mac's view of the cloud it checks. Steps and
 * order follow docs/cloud-preview.md; commands follow
 * packages/cli/src/cloud-command.ts (deploy is human-only, so the person runs it).
 */
import { copyingOn } from '../cloud/mac-mirror-settings.js';
import { cloudStackView } from '../cloud/mac-stack-view.js';
import { macCloudDir, readMacCloudState } from '../cloud/mac-state.js';
import { readStackConfig } from '../cloud/stack-config.js';
import { bundledCliCommand } from './bundled-cli.js';
import { CLOUD_PREVIEW_DOC, done, todo, type CloudSnapshot, type SetupGuide } from './guide-types.js';
import { settingsPaneLink } from './registry.js';

/** Bundles built from source, where the guide's commands put them (docs/cloud-preview.md). Without these, the CLI downloads the release's own. */
const BUNDLES = 'SIDEBOARD_SPRITES_BUNDLE=$HOME/sideboard-workspace-bundle.tgz SIDEBOARD_SPRITES_HOST_BUNDLE=$HOME/sideboard-cloud-host-bundle.tgz';

/**
 * Steps and order follow docs/cloud-preview.md: stack file, deploy, approve and sign in, then a workspace. The `how`
 * text is written for the Lead: what it does itself, and the little it hands the person. `bundled` runs the CLI
 * inside Sideboard.app; without it (a Dev build) the commands say `sideboard`.
 */
export function cloudGuide(bundled: string | null): SetupGuide {
  const cli = bundled ?? 'sideboard';
  const whichCli = bundled
    ? `Use the CLI inside Sideboard.app, which is the app's version: ${bundled} (written <cli> below). Do not install the npm one; it can be behind.`
    : 'This build ships no CLI. Use `node <checkout>/packages/cli/dist/index.js` (written <cli> below) from a checkout built at this app\'s version; check `<cli> --version` against the app, because an older one behaves differently.';
  return {
    id: 'cloud-preview',
    title: 'Cloud workspaces (preview)',
    summary: `Run workspaces on a cloud host in the person's own Fly account. Walk them through it: do every step you can yourself, one at a time, and ask them only for what is theirs (a Fly login, one command to paste, the approval, sign-ins). Before any lid test, go through the list in the last step. ${CLOUD_PREVIEW_DOC} has the details (cost, security limits).`,
    source: CLOUD_PREVIEW_DOC,
    steps: [
      {
        id: 'init',
        title: 'Get ready and write the stack file',
        how: [
          `You do this step yourself. ${whichCli}`,
          '1. `fly auth whoami`; if signed out, they run `fly auth login`. Sideboard must be signed in under Settings → Remote.',
          '2. Sprites org slug: `fly orgs list`, then `fly sprites api -o <fly-org> /v1/sprites` and read org.name. `fly orgs list` calls the personal org "personal", which is not its slug. Do not send them to a dashboard for it.',
          '3. Bundles: build nothing if `gh release view v<cli version> -R mattlevine/sideboard --json assets` lists sideboard-workspace-bundle.tgz and sideboard-cloud-host-bundle.tgz (releases after 0.1.403 that carry them): deploy downloads them.',
          'Otherwise, with Docker running, in a workspace on https://github.com/mattlevine/sideboard (add the project if needed), `git fetch --tags && git checkout --detach v<cli version>`, and run its docs/cloud-preview.md Deploy step 1 as a long-running job (slow on Apple Silicon: say so).',
          '4. `<cli> cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>` with the real slugs (`--org personal` works; with one org both flags can be left out). Tell them the estimate it prints. A personal org works; a dedicated one is safer, because a stolen host token might reach that org\'s private network.',
        ].join('\n'),
        action: { kind: 'person', agentRuns: true, link: settingsPaneLink('cloud'), command: `${cli} cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>` },
        check: (ctx) => (ctx.cloud()?.configured ? done('The stack file is written.') : todo('No stack file on this Mac yet.')),
      },
      {
        id: 'deploy',
        title: 'Deploy the cloud host',
        how: [
          'Deploy is human-only; agents cannot run it. Give the person this one line, filled in and checked, to paste into their own terminal:',
          `\`${cli} cloud deploy --workspaces\``,
          `Source-built bundles: put \`${BUNDLES}\` in front.`,
          'It takes several minutes, prints a code, waits for their approval on this Mac, and ends with "Deploy complete". If it stops first, read the error with them; the same line resumes.',
          'A host that already exists keeps its code. To move it to a newer release, they run the same line with `cloud upgrade` in place of `cloud deploy --workspaces` (source bundles: rebuild them first).',
          'You cannot see their terminal: ask, and go on only once they say it printed "Deploy complete". Then run `<cli> cloud status` yourself.',
          'A running deploy holds a "host access" token, so revoke none before they have seen "Deploy complete". Then, for a leftover Sprites org token status flags, say which one, and only on their yes revoke it with `fly sprites api -o <fly-org> /v1/tokens/<id> -X DELETE` (`… /v1/tokens` lists them). Never revoke a token status does not flag, or the "flyctl" one your own `fly sprites` calls made.',
        ].join('\n'),
        action: { kind: 'person', link: settingsPaneLink('cloud'), command: `${cli} cloud deploy --workspaces` },
        check: (ctx) => (ctx.cloud()?.deployed ? done('A cloud host is deployed.') : todo('No cloud host deployed from this Mac yet.')),
      },
      {
        id: 'approve',
        title: 'Approve the cloud host on this Mac',
        how: 'Needs you → Approve your cloud host, when the code matches. Then the person signs in under Settings → Cloud themselves: for Claude they run claude setup-token and paste what it prints under Claude; for Codex they press Sign in to ChatGPT. No turn starts until then, and no API key stands in. Never ask for a key or token in chat. Then the GitHub App, needed for any push and to read a private repo: call set_up_cloud_github (the person only presses Create and Install on GitHub) and check with get_cloud_github; or the person uses Settings → Cloud → GitHub. One App per repo owner.\n' +
          'Then chat copying (next step): they press Start copying on Needs you, or you turn it on when they say yes. Without it, nothing continues in the cloud when this Mac sleeps.',
        action: { kind: 'person', link: settingsPaneLink('cloud') },
        check: (ctx) =>
          ctx.cloud()?.approved ? done('This Mac approved the cloud host.') : todo('Waiting for the person to approve the host on this Mac.'),
      },
      {
        id: 'copy-chats',
        title: 'Copy chats to the cloud',
        how: [
          'Once the host is approved, offer this: their phone can then read this Mac’s chats with the Mac off, and the cloud can continue a turn when the Mac sleeps.',
          'Say what goes: messages, tool output, session files, changed files and env files, secrets included; and, for every copied project (even one with no chats), the git name and email they commit with there. A project set to Keep on this Mac (Settings → Cloud) is never sent.',
          'When the person says yes, call set_setting with cloud.copyChats true; they confirm on the card. false stops it and deletes the copy.',
          'They can also do it themselves: Needs you asks "Your cloud can’t take over yet" → Start copying (also Settings → Cloud → Your chats in your cloud).',
        ].join('\n'),
        action: { kind: 'setting', changes: [{ key: 'cloud.copyChats', value: true }] },
        optional: true,
        check: (ctx) => (ctx.cloud()?.copying ? done('Chats are copied to the cloud host.') : todo('Chats are not being copied to the cloud host.')),
      },
      {
        id: 'workspace',
        title: 'Create a cloud workspace',
        how: [
          'create_workspace with host "cloud", sourceType "branch" and a pushed branch as sourceRef (New workspace in the Mac app always creates on the Mac). A PR number is refused: for a pull request pass its head branch. One from a fork cannot start this way. It runs Claude, whatever agent you pass.',
          'Before any lid test, all three, or do not suggest closing the lid:',
          '1. Chat copying is on (the copy-chats step).',
          '2. Their phone is added: paired under Settings → Remote, then they open on it the Mac that deployed the host and tap Add this phone.',
          '3. One turn has run directly in the cloud: send a message in a cloud workspace and wait for the reply.',
        ].join('\n'),
        action: { kind: 'person', link: settingsPaneLink('cloud') },
        check: (ctx) => {
          const n = ctx.cloud()?.workspaces ?? 0;
          return n > 0 ? done(`${n} cloud workspace${n === 1 ? '' : 's'}.`) : todo('No cloud workspace yet.');
        },
      },
    ],
  };
}

export const CLOUD_GUIDE: SetupGuide = cloudGuide(bundledCliCommand());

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
