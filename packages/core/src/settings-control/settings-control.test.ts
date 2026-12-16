import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatOrchestratorPlanAnswers,
  formatPlanQuestionAnswers,
  latestPendingPlanQuestions,
  type PlanQuestion,
} from '../plan/ask-user.js';
import {
  loadAppSettings,
  updateAdvancedSettings,
  updateIntegrationsSettings,
  updateAppEnvironment,
} from '../store/app-settings.js';
import { recordPersonSend } from '../store/person-send.js';
import { requestSettingChangeForAgent, getSettingsForAgent } from './agent-api.js';
import {
  createSettingsRequest,
  onSettingsApplied,
  pendingSettingsRequest,
  readSettingsAudit,
  resolveSettingsAnswer,
  settingsAuditPath,
  SETTINGS_REQUEST_TTL_MS,
} from './requests.js';
import { SETTINGS_REGISTRY } from './registry.js';
import { readSettingsView } from './index.js';

const LEAD = 'lead-1';

/** What the composer picker / phone Needs you row sends when the person picks `label`. */
function personPicks(question: PlanQuestion, label: string): string {
  return formatPlanQuestionAnswers([question], [{ questionIndex: 0, selected: [label] }]);
}

function ask(changes: Array<{ key: string; value: unknown }>, chatId = LEAD) {
  const out = requestSettingChangeForAgent({ changes }, { chatId, title: 'Lead' }, { stamp: () => undefined });
  if (!out.ok) throw new Error(out.error);
  return out;
}

describe('settings the Lead changes', () => {
  const prev = { data: process.env.SIDEBOARD_APP_DATA, vault: process.env.SIDEBOARD_SECRET_VAULT };
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-settings-control-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  });

  afterEach(() => {
    for (const [key, value] of [
      ['SIDEBOARD_APP_DATA', prev.data],
      ['SIDEBOARD_SECRET_VAULT', prev.vault],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('reading', () => {
    it('never returns a secret value, only set / not set', () => {
      const secrets = ['lin_api_SECRET123', 'ghp_SECRET456', 'xapp-SECRET789', 'sk-ant-SECRET000'];
      updateIntegrationsSettings({ linearApiKey: secrets[0], githubPat: secrets[1], slackAppToken: secrets[2] });
      updateAppEnvironment({ ANTHROPIC_API_KEY: secrets[3]! });
      const view = getSettingsForAgent({}, LEAD);
      const text = JSON.stringify(view);
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).not.toContain('ANTHROPIC_API_KEY');
      if ('error' in view) throw new Error(view.error);
      const byLabel = Object.fromEntries(view.credentials.map((c) => [c.label, c.status]));
      expect(byLabel.Linear).toBe('set');
      expect(byLabel['GitHub personal access token']).toBe('set');
      expect(byLabel['Slack app token']).toBe('set');
      expect(byLabel.AbleTime).toBe('not set');
      expect(view.credentials.every((c) => c.status === 'set' || c.status === 'not set')).toBe(true);
      expect(view.credentials.every((c) => c.link.startsWith('sideboard://settings/'))).toBe(true);
    });

    it('shows current values with descriptions and filters by section', () => {
      updateAdvancedSettings({ theme: 'dark' });
      const view = readSettingsView({ section: 'appearance' });
      expect(view.settings.map((s) => s.key)).toEqual(['appearance.theme', 'appearance.chatTextScale']);
      const theme = view.settings[0]!;
      expect(theme).toMatchObject({ value: 'dark', values: ['system', 'light', 'dark'], link: 'sideboard://settings/appearance' });
      expect(theme.description).toMatch(/Light, Dark, or System/);
      expect(getSettingsForAgent({ section: 'nope' })).toEqual({ error: expect.stringMatching(/section is one of/) });
    });

    it('describes every allowlisted setting and links its pane', () => {
      for (const def of SETTINGS_REGISTRY) {
        expect(def.description.length, def.key).toBeGreaterThan(10);
        expect(def.read(loadAppSettings()), def.key).not.toBeUndefined();
      }
    });
  });

  describe('changing', () => {
    it('changes nothing until the person answers the card, then applies it', () => {
      updateAdvancedSettings({ theme: 'dark' });
      const out = ask([{ key: 'appearance.theme', value: 'light' }]);
      const question = out.questions[0];
      expect(question.question).toMatch(/^Change Theme from dark to light\?/);
      expect(question.forPerson).toBe(true);
      expect(question.options.map((o) => o.label)).toEqual(['Apply: Theme → light', 'Keep it as it is']);
      // Asking wrote no setting.
      expect(loadAppSettings().advanced.theme).toBe('dark');

      const applied: string[][] = [];
      const off = onSettingsApplied((e) => applied.push(e.keys));
      recordPersonSend({ id: LEAD }, personPicks(question, question.options[0]!.label), 'desktop');
      off();
      expect(loadAppSettings().advanced.theme).toBe('light');
      expect(applied).toEqual([['appearance.theme']]);
      expect(pendingSettingsRequest(LEAD)).toBeNull();
    });

    it('declines on Keep, and dismisses on any other message from the person', () => {
      const first = ask([{ key: 'advanced.showCost', value: true }]);
      recordPersonSend({ id: LEAD }, personPicks(first.questions[0], 'Keep it as it is'));
      expect(loadAppSettings().advanced.showCost).toBeUndefined();

      const second = ask([{ key: 'advanced.showCost', value: true }]);
      recordPersonSend({ id: LEAD }, 'actually, what does that do?');
      expect(loadAppSettings().advanced.showCost).toBeUndefined();
      // The card is gone, so a later Apply for it does nothing.
      recordPersonSend({ id: LEAD }, personPicks(second.questions[0], second.questions[0].options[0]!.label));
      expect(loadAppSettings().advanced.showCost).toBeUndefined();
      expect(readSettingsAudit({ chatId: LEAD }).map((e) => e.outcome)).toEqual(['declined', 'dismissed']);
    });

    it("rejects another orchestrator's or the agent's own \"allow\": only the person's send path applies", () => {
      const out = ask([{ key: 'notifications.needsInput', value: false }]);
      const apply = out.questions[0].options[0]!.label;
      // An orchestrator's answer_ask text, or send_to_chat "allow", goes through Orchestrator.send,
      // which never calls recordPersonSend / resolveSettingsAnswer. Nothing here applies.
      const orchestratorAnswer = formatOrchestratorPlanAnswers([out.questions[0]], [apply], 'Other orchestrator');
      expect(orchestratorAnswer).toContain(apply);
      expect(loadAppSettings().advanced.notifyNeedsInput).toBeUndefined();
      expect(pendingSettingsRequest(LEAD)?.status).toBe('pending');
      // The person's answer on another chat (a worker's card) cannot decide the Lead's card either.
      recordPersonSend({ id: 'some-worker' }, personPicks(out.questions[0], apply));
      expect(loadAppSettings().advanced.notifyNeedsInput).toBeUndefined();
      // A person writing "allow" in prose is not the card's answer: dismissed, not applied.
      recordPersonSend({ id: LEAD }, 'allow');
      expect(loadAppSettings().advanced.notifyNeedsInput).toBeUndefined();
      expect(readSettingsAudit({ chatId: LEAD }).at(-1)?.outcome).toBe('dismissed');
    });

    it('enforces the allowlist: unknown keys, secrets, and bad values are refused', () => {
      for (const key of ['integrations.githubPat', 'environment.ANTHROPIC_API_KEY', 'advanced.worktreeMaxCount', 'linearApiKey']) {
        const out = requestSettingChangeForAgent({ changes: [{ key, value: 'x' }] }, { chatId: LEAD, title: 'Lead' }, { stamp: () => undefined });
        expect(out.ok, key).toBe(false);
        if (!out.ok) expect(out.error).toMatch(/not a setting the Lead may change/);
      }
      const bad = [
        { key: 'appearance.theme', value: 'neon' },
        { key: 'advanced.maxConcurrent', value: 99 },
        { key: 'notifications.failed', value: 'maybe' },
        { key: 'git.branchPrefix', value: 'a\nb' },
      ];
      for (const change of bad) {
        const out = createSettingsRequest({ chatId: LEAD, chatTitle: 'Lead', changes: [change] });
        expect(out.ok, change.key).toBe(false);
      }
      expect(createSettingsRequest({ chatId: '', chatTitle: 'x', changes: [{ key: 'appearance.theme', value: 'light' }] }).ok).toBe(false);
      expect(createSettingsRequest({ chatId: LEAD, chatTitle: 'Lead', changes: [{ key: 'appearance.theme', value: 'system' }] })).toEqual({
        ok: false,
        error: 'Already set: nothing would change.',
      });
    });

    it('names the risk for a change that widens access, and the person must accept it', () => {
      const out = ask([{ key: 'assistants.publicAddress', value: true }]);
      const q = out.questions[0];
      expect(q.header).toBe('Risky setting');
      expect(q.question).toMatch(/Risk: Opens a public internet address/);
      expect(q.options[0]!.label).toMatch(/\(I accept the risk\)$/);
      expect(q.options[0]!.description).toMatch(/^Risk: /);
      expect(out.changes[0]!.risk).toMatch(/public internet address/);
      recordPersonSend({ id: LEAD }, personPicks(q, q.options[0]!.label), 'phone');
      const s = loadAppSettings().integrations;
      expect(s.mcpHttpEnabled).toBe(true);
      expect(s.mcpEdgeEnabled).toBe(true);
      // Turning failure notifications off quiets a failure signal: also risky. Turning them on is not.
      expect(ask([{ key: 'notifications.failed', value: false }]).questions[0].header).toBe('Risky setting');
      expect(ask([{ key: 'cloud.workspacesPreview', value: true }]).changes[0]!.risk).toMatch(/cost money/);
      expect(ask([{ key: 'appearance.theme', value: 'light' }]).changes[0]!.risk).toBeNull();
    });

    it('applies several changes on one card, and refuses a stale card', () => {
      const out = ask([
        { key: 'notifications.needsInput', value: true },
        { key: 'notifications.failed', value: true },
        { key: 'notifications.finished', value: true },
      ].map((c) => ({ ...c, value: false })));
      expect(out.questions[0].question).toMatch(/Change these 3 settings\?/);
      // The person changes one in Settings before answering the card.
      updateAdvancedSettings({ notifyFailed: false });
      recordPersonSend({ id: LEAD }, personPicks(out.questions[0], out.questions[0].options[0]!.label));
      const a = loadAppSettings().advanced;
      expect(a.notifyNeedsInput).toBeUndefined();
      expect(a.notifyFinished).toBeUndefined();
      const last = readSettingsAudit({ chatId: LEAD }).at(-1)!;
      expect(last.outcome).toBe('stale');
      expect(last.note).toMatch(/A chat failed changed/);
    });

    it('expires a card the person never answered, and one card supersedes the last', () => {
      const now = new Date('2026-12-16T10:00:00Z');
      const first = createSettingsRequest({ chatId: LEAD, chatTitle: 'Lead', changes: [{ key: 'advanced.showCost', value: true }], now });
      const second = createSettingsRequest({ chatId: LEAD, chatTitle: 'Lead', changes: [{ key: 'appearance.theme', value: 'dark' }], now });
      if (!first.ok || !second.ok) throw new Error('create');
      expect(pendingSettingsRequest(LEAD)?.id).toBe(second.request.id);
      const late = new Date(now.getTime() + SETTINGS_REQUEST_TTL_MS + 1);
      const out = resolveSettingsAnswer({
        chatId: LEAD,
        message: personPicks(second.request.question, second.request.applyLabel),
        via: 'desktop',
        now: late,
      });
      expect(out?.outcome).toBe('expired');
      expect(loadAppSettings().advanced.theme).toBeUndefined();
      expect(readSettingsAudit({ chatId: LEAD }).map((e) => e.outcome)).toEqual(['superseded', 'expired']);
    });
  });

  describe('audit', () => {
    it('records who asked, when, old → new, the risk, and the answer that decided it', () => {
      const out = ask([{ key: 'appearance.theme', value: 'light' }]);
      const label = out.questions[0].options[0]!.label;
      recordPersonSend({ id: LEAD }, personPicks(out.questions[0], label), 'phone');
      const [entry] = readSettingsAudit();
      expect(entry).toMatchObject({
        requestId: out.requestId,
        chatId: LEAD,
        chatTitle: 'Lead',
        outcome: 'applied',
        changes: [{ key: 'appearance.theme', label: 'Theme', from: 'system', to: 'light', risk: null }],
        answer: { via: 'phone', picked: [label] },
      });
      expect(Date.parse(entry!.at)).not.toBeNaN();
      expect(Date.parse(entry!.requestedAt)).not.toBeNaN();
      expect(statSync(settingsAuditPath()).mode & 0o777).toBe(0o600);
      expect(readFileSync(settingsAuditPath(), 'utf8').trim().split('\n')).toHaveLength(1);
      // get_settings shows the Lead how it went, so it verifies instead of assuming.
      const view = readSettingsView({ chatId: LEAD });
      expect(view.recent).toEqual([expect.objectContaining({ outcome: 'applied', changes: ['appearance.theme: system → light'] })]);
    });
  });

  describe('the card', () => {
    it('shows in the composer and on Needs you from the set_setting result', () => {
      const out = ask([{ key: 'appearance.theme', value: 'light' }]);
      const parts = [
        {
          type: 'tool',
          id: 't1',
          name: 'mcp__sideboard__set_setting',
          input: { changes: [{ key: 'appearance.theme', value: 'light' }] },
          result: JSON.stringify(out),
          status: 'done',
        },
      ];
      const pending = latestPendingPlanQuestions({ messages: [{ role: 'agent', parts }], status: 'idle' });
      expect(pending?.questions[0]).toMatchObject({ forPerson: true, header: 'Setting' });
      expect(pending?.questions[0]!.options[0]!.label).toBe('Apply: Theme → light');
      // A refused call raises no card.
      const refused = [{ ...parts[0]!, result: JSON.stringify({ ok: false, error: 'nope' }) }];
      expect(latestPendingPlanQuestions({ messages: [{ role: 'agent', parts: refused }], status: 'idle' })).toBeNull();
    });
  });
});
