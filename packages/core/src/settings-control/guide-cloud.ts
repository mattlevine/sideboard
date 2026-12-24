/**
 * The cloud preview guide and the Mac's view of the cloud it checks. Steps and
 * order follow docs/cloud-preview.md; commands follow
 * packages/cli/src/cloud-command.ts (deploy is human-only, so the person runs it).
 */
import { recordedConnectors } from '../cloud/cli/sprites-connectors.js';
import { cloudStackView } from '../cloud/mac-stack-view.js';
import { macCloudDir, readMacCloudState } from '../cloud/mac-state.js';
import { readStackConfig } from '../cloud/stack-config.js';
import type { AppSettings } from '../store/app-settings.js';
import { CLOUD_PREVIEW_DOC, done, todo, type CloudModelCredential, type CloudSnapshot, type SetupGuide } from './guide-types.js';
import { settingsPaneLink } from './registry.js';

const MODEL_KEY_NAMES = new Set(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);

/**
 * Where the person is on the key step when nothing usable is in the cloud yet:
 * key names and scope only, never a value.
 */
export function localModelKeyHint(settings: AppSettings): string {
  const names = Object.keys(settings.environment);
  const owners = settings.environmentOwners ?? {};
  const accountScope = names.filter((n) => MODEL_KEY_NAMES.has(n) && !owners[n]);
  if (accountScope.length) {
    return `${accountScope.join(', ')} is in Settings → Environment for all projects but not in the cloud yet: check it on the approval sheet (Needs you → Approve your cloud host), or run sideboard cloud deploy --workspaces again to approve a new key.`;
  }
  const scoped = names.filter((n) => [...MODEL_KEY_NAMES].some((k) => n.endsWith(`_${k}`)) || (MODEL_KEY_NAMES.has(n) && owners[n]));
  if (scoped.length) {
    return `Only a project-scoped key (${scoped.join(', ')}) is set. The cloud needs one named exactly ANTHROPIC_API_KEY, for all projects, in Settings → Environment.`;
  }
  return 'No cloud key yet: add a separate, spend-capped ANTHROPIC_API_KEY for all projects in Settings → Environment.';
}

/** Account-scope keys a cloud workspace uses (docs/cloud-preview.md "Deploy" step 1). */
const CLOUD_ACCOUNT_KEYS = ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

function accountKeys(settings: AppSettings): string[] {
  const owners = settings.environmentOwners ?? {};
  return CLOUD_ACCOUNT_KEYS.filter((k) => k in settings.environment && !owners[k]);
}

/** Steps and order follow docs/cloud-preview.md: keys, stack file, deploy, approve, the key at work, a workspace, then the local copies. */
export const CLOUD_GUIDE: SetupGuide = {
  id: 'cloud-preview',
  title: 'Cloud workspaces (preview)',
  summary: `Run workspaces on a cloud host in the person's own Fly account. ${CLOUD_PREVIEW_DOC} has the details of each step (Fly login, Sprites, the workspace and host bundles, cost); this guide adds the checks.`,
  source: CLOUD_PREVIEW_DOC,
  steps: [
    {
      id: 'switch',
      title: 'Turn on Cloud workspaces (preview)',
      how: 'Propose the switch with set_setting. The card names the risk; the person answers it.',
      action: { kind: 'setting', changes: [{ key: 'cloud.workspacesPreview', value: true }] },
      check: (ctx) =>
        ctx.settings().advanced.cloudWorkspacesPreview === true
          ? done('The preview switch is on.')
          : todo('The preview switch is off.'),
    },
    {
      id: 'keys',
      title: 'Put the cloud keys in Sideboard',
      how: 'Before deploy, the person adds in Settings → Environment, for all projects (not a project key: its prefix hides it from the cloud), ANTHROPIC_API_KEY: a separate, spend-capped key. No GitHub token: cloud agents use the person’s GitHub App (the approve step). Never ask for a key in chat.',
      action: { kind: 'person', link: settingsPaneLink('environment') },
      check: (ctx) => {
        if (ctx.cloud()?.modelKeys.length) return done('The cloud already has its model key.');
        const here = accountKeys(ctx.settings());
        return here.includes('ANTHROPIC_API_KEY')
          ? done(`In Settings → Environment for all projects: ${here.join(', ')} (values not shown).`)
          : todo(localModelKeyHint(ctx.settings()));
      },
    },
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
      how: 'Needs you → Approve your cloud host, when the code matches. On the sheet the person checks ANTHROPIC_API_KEY (on Sprites it becomes a Connector). Then Settings → Cloud → Create GitHub App, and on GitHub installs it on the repositories the cloud works on (needed for any push, and to read a private repo). One App per owner: for an organization’s repos, another App created in that organization.',
      action: { kind: 'person', link: settingsPaneLink('cloud') },
      check: (ctx) =>
        ctx.cloud()?.approved ? done('This Mac approved the cloud host.') : todo('Waiting for the person to approve the host on this Mac.'),
    },
    {
      id: 'key',
      title: 'The model key is at work in the cloud',
      how: 'An approved ANTHROPIC_API_KEY that the host can use: a Sprites Connector the host knows, or a pushed key marked Cloud-only. A Connector made after the last deploy needs sideboard cloud deploy --workspaces again (the person runs it).',
      action: { kind: 'person', link: settingsPaneLink('cloud'), command: 'sideboard cloud deploy --workspaces' },
      check: (ctx) => {
        const cloud = ctx.cloud();
        if (cloud?.locked) return todo('The cloud was locked; no key is usable until a new deploy.');
        const keys = cloud?.modelKeys ?? [];
        if (keys.length) {
          return done(
            keys.map((k) => `${k.key} (${k.where === 'connector' ? 'Sprites Connector' : 'cloud-only, in the host vault'})`).join(', ') +
              '. Values not shown.',
          );
        }
        if (cloud?.pendingConnectors.length) {
          return todo(
            `${cloud.pendingConnectors.join(', ')} is a Sprites Connector the host does not know yet: run sideboard cloud deploy --workspaces again.`,
          );
        }
        return todo(localModelKeyHint(ctx.settings()));
      },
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
    {
      id: 'local-copies',
      title: 'Decide about the local copies of the cloud keys',
      how: `A trade-off, not a fix (${CLOUD_PREVIEW_DOC}, "Know what stays in sync"). Kept here, every local agent gets the cloud keys too. Deleted here, the cloud copies stay, revocable under Settings → Remote → Cloud, but a key with the same name added later goes to the cloud at the next sync without asking. Explain both; the person decides.`,
      action: { kind: 'person', link: settingsPaneLink('environment') },
      optional: true,
      check: (ctx) => {
        const here = accountKeys(ctx.settings());
        return here.length
          ? done(`Kept here: ${here.join(', ')}. Local agents get them too.`)
          : done('Not kept here. The cloud copies stay until revoked; reusing a name sends the new key to the cloud.');
      },
    },
  ],
};

type LogLike = { kind: string; target?: { secret?: string; version?: number } };

/**
 * The Mac's view of the cloud (~/.sideboard/cloud): never a value. A model key
 * counts only when it is usable by a workspace now: on Sprites, a recorded
 * Connector (cloud-only by design; a revoke deletes the record); otherwise a
 * pushed model key the person marked Cloud-only whose version was not revoked.
 * Lock voids both.
 */
export function cloudSnapshot(dir: string = macCloudDir()): CloudSnapshot | null {
  const config = readStackConfig(dir);
  if (!config) return null;
  const view = cloudStackView(dir);
  const state = readMacCloudState(dir);
  const log = (state.client.log ?? []) as unknown as LogLike[];
  const locked =
    log.some((e) => e.kind === 'lock') || Boolean((state.stack?.sprites as { lockedAt?: number } | undefined)?.lockedAt);
  const modelKeys: CloudModelCredential[] = [];
  const pendingConnectors: string[] = [];
  if (!locked) {
    if (config.workspaces.provider === 'sprites') {
      // A connector made since the last deploy is unknown to the host until `deploy --workspaces` runs again.
      const needsDeploy = (state.stack?.sprites as { needsDeploy?: boolean } | undefined)?.needsDeploy === true;
      for (const list of Object.values(recordedConnectors(dir))) {
        for (const c of list) {
          if (!MODEL_KEY_NAMES.has(c.key)) continue;
          if (needsDeploy) pendingConnectors.push(c.key);
          else modelKeys.push({ key: c.key, where: 'connector' });
        }
      }
    } else {
      const pushed = (state.stack?.pushed ?? {}) as Record<string, { version: number; cloudOnly?: boolean }>;
      const revoked = new Set(
        log.filter((e) => e.kind === 'revoke-secret' && e.target?.secret).map((e) => `${e.target!.secret}@${e.target!.version}`),
      );
      for (const [id, p] of Object.entries(pushed)) {
        const key = id.startsWith('env:') ? id.slice(id.lastIndexOf(':') + 1) : '';
        if (MODEL_KEY_NAMES.has(key) && p.cloudOnly === true && !revoked.has(`${id}@${p.version}`)) {
          modelKeys.push({ key, where: 'vault' });
        }
      }
    }
  }
  const rows = state.client.rows ?? {};
  return {
    configured: true,
    deployed: Boolean(view?.code || view?.image),
    approved: Boolean(view?.approved),
    locked,
    modelKeys: dedupeKeys(modelKeys),
    pendingConnectors: [...new Set(pendingConnectors)],
    workspaces: Object.values(rows).filter((r) => r.lifecycle === 'live').length,
  };
}

function dedupeKeys(keys: CloudModelCredential[]): CloudModelCredential[] {
  const seen = new Set<string>();
  return keys.filter((k) => (seen.has(`${k.key}:${k.where}`) ? false : (seen.add(`${k.key}:${k.where}`), true)));
}
