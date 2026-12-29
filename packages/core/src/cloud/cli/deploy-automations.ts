/**
 * Cloud automations' half of `deploy --workspaces` on Sprites
 * (docs/system/cloud-automations-sandbox.md): their template, with this Mac's
 * Vercel CLI version, and their token. Nothing is built until the release's
 * host lists `AUTOMATIONS_FEATURE`.
 */
import { execFileSync } from 'node:child_process';
import { refuseOtherRelease } from '../bundle-release.js';
import { automationsListed } from '../automation/sandbox.js';
import { shippedHostLists } from '../host/host-options.js';
import { automationTemplateScript, DEFAULT_VERCEL_VERSION, isVercelVersion } from '../sprites/automation-template.js';
import { ensureAutomationTemplate, mintAutomationToken, type Template } from '../sprites/provision.js';
import type { MintedToken, SpritesApi } from '../sprites/sprites-api.js';
import { automationTemplateName } from '../sprites/naming.js';
import { uploadBundle } from '../sprites/template-setup.js';
import type { StackConfig } from '../stack-config.js';

export type AutomationDeployDeps = {
  bundle(release: string): Promise<Buffer>;
  /** This Mac's Vercel CLI version, or null when it has none (default: `vercel --version`). */
  vercelVersion?: () => Promise<string | null>;
  /** Tests: the features of the host being deployed. */
  hostLists?: () => readonly string[];
};

const BUNDLE_PATH = '/tmp/sideboard-automation.tgz';

export function macVercelVersion(run: () => string = () => execFileSync('vercel', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 })): string | null {
  try {
    const version = run().trim().split('\n').pop()?.replace(/^Vercel CLI\s+/i, '').trim() ?? '';
    return isVercelVersion(version) ? version : null;
  } catch {
    return null;
  }
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** Automations are beside the workspaces: their setup failing never stops the workspaces' deploy. */
const skipped = (out: (line: string) => void, err: unknown, failed?: (why: string) => void): void => {
  out(`Cloud automations were not set up, so they will not run until another deploy succeeds: ${reason(err)}`);
  failed?.(reason(err));
};

/** The automations' template, or null: the feature is off, or making it failed. */
export async function ensureAutomationSetup(admin: SpritesApi, deps: AutomationDeployDeps, config: StackConfig, out: (line: string) => void, failed?: (why: string) => void): Promise<Template | null> {
  if (!automationsListed((deps.hostLists ?? shippedHostLists)())) return null;
  try {
    return await makeTemplate(admin, deps, config, out);
  } catch (err) {
    skipped(out, err, failed);
    // Not left running on what did not finish.
    await admin.stopSprite(automationTemplateName(config.name, config.release), { cold: true }).catch(() => {});
    return null;
  }
}

async function makeTemplate(admin: SpritesApi, deps: AutomationDeployDeps, config: StackConfig, out: (line: string) => void): Promise<Template> {
  let version = await (deps.vercelVersion ? deps.vercelVersion() : Promise.resolve(macVercelVersion()));
  if (!version) {
    version = DEFAULT_VERCEL_VERSION;
    out(`No Vercel CLI on this Mac; cloud automations get ${version}.`);
  }
  const vercelVersion = version;
  const template = await ensureAutomationTemplate(admin, {
    stack: config.name,
    release: config.release,
    vercelVersion,
    policy: [{ action: 'deny', domain: '*' }],
    prepare: async (name) => {
      const bytes = await deps.bundle(config.release);
      refuseOtherRelease('workspace', bytes, config.release);
      const sha256 = await uploadBundle(admin, name, bytes, BUNDLE_PATH);
      const r = await admin.exec(name, ['sh', '-c', automationTemplateScript({ path: BUNDLE_PATH, sha256 }, { vercelVersion })], { user: 'root', timeoutMs: 600_000 });
      if (r.exitCode !== 0 || !r.stdout.includes('automation-template-ready')) throw new Error(`the automation template setup failed: ${(r.stderr || r.stdout).slice(-300)}`);
    },
  });
  out(`Automation template ${template.name} (checkpoint ${template.checkpoint}).`);
  return template;
}

/** The host's secret and settings for automations, and the token id to record. Nothing without a template. */
export async function automationHostConfig(admin: SpritesApi, config: StackConfig, template: Template | null, out: (line: string) => void, failed?: (why: string) => void) {
  const none = { env: {}, secrets: {} as Record<string, string>, tokens: [] as MintedToken[] };
  if (!template) return none;
  let token: MintedToken;
  try {
    token = await mintAutomationToken(admin, config.name);
  } catch (err) {
    skipped(out, err, failed);
    return none;
  }
  return {
    env: { automations: { template: template.name, checkpoint: template.checkpoint, maxMonthlyCents: config.limits.maxAutomationMonthlyCents, maxSpriteCents: config.sprites.spendLimitCents } },
    secrets: { SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN: token.token } as Record<string, string>,
    tokens: [token],
  };
}
