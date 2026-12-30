/**
 * The automations' own monthly budget (docs/system/cloud-automations-sandbox.md):
 * their Sprites and nothing else. At 80% and 100% a Needs you card, which pushes
 * once; at 100% only automations stop. The workspaces' dollar, machine-hour and
 * count limits neither see these Sprites nor stop them (host-pool.ts lists only
 * workspaces), and this stops none of theirs. A usage reading that cannot be
 * trusted starts no automation and leaves the workspaces' leases alone.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { automationCents, rowCents, USAGE_STALE_MS } from '../sprites/cost.js';
import { automationPrefix } from '../sprites/naming.js';
import type { SpritesApi, UsageRow } from '../sprites/sprites-api.js';
import type { CloudHost } from './cloud-host.js';
import { openCards, raiseCard, resolveCard } from './host-journal-ops.js';
import { monthStart } from './host-pool.js';

export const DEFAULT_AUTOMATION_MONTHLY_CENTS = 2000;

/** What the host keeps about automations across a restart: which template each Sprite came from, and the month's notices. */
export type AutomationState = { v: 1; sprites: Record<string, { id: string; template: string; checkpoint: string }>; stopped: number | null; warned80: number | null };

export class AutomationStateFile {
  state: AutomationState = { v: 1, sprites: {}, stopped: null, warned80: null };

  constructor(private readonly dir: string) {
    try {
      const path = join(dir, 'automations.json');
      const saved = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as AutomationState) : null;
      if (saved?.v === 1 && saved.sprites) this.state = saved;
    } catch {
      // Unreadable: a Sprite with no record is destroyed and made again.
    }
  }

  save(): void {
    const path = join(this.dir, 'automations.json');
    writeFileSync(`${path}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
}

export type BudgetRefusal = { code: 'budget' | 'sprite-limit' | 'usage-unknown'; reason: string };

export type AutomationBudgetOptions = {
  stack: string;
  maxMonthlyCents: number;
  /** Each Sprite's own limit, held here as well as by the platform (§21.9). */
  maxSpriteCents?: number;
  /** The automation token: which of them are running. */
  api: SpritesApi;
  /** The usage token. Without one nothing is metered, so nothing starts. */
  usage?: SpritesApi;
  now: () => number;
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export class AutomationBudget {
  cents = 0;
  /** The last reading; null before one, and after one that could not be trusted. */
  private rows: UsageRow[] | null = null;

  constructor(
    private readonly host: CloudHost,
    private readonly file: AutomationStateFile,
    private readonly o: AutomationBudgetOptions,
    /** The budget ran out: stop what is running. */
    private readonly stop: () => Promise<unknown>,
  ) {}

  get stopped(): boolean {
    return this.file.state.stopped === monthStart(this.o.now());
  }

  /** This month's reading, with its cards raised and a stop applied or lifted. Null when it cannot be trusted. */
  async read(): Promise<UsageRow[] | null> {
    const since = monthStart(this.o.now());
    let rows: UsageRow[];
    try {
      if (!this.o.usage) throw new Error('no usage token');
      rows = await this.o.usage.usage(new Date(since).toISOString());
      const prefix = automationPrefix(this.o.stack);
      for (const s of await this.o.api.listSprites()) {
        if (!s.name.startsWith(prefix) || s.status !== 'running') continue;
        // Started within the window: no fresh row yet (platform lag), and its unrecorded spend is at most that.
        if (this.o.now() - Math.max(s.lastStartAt ?? 0, s.createdAt ?? 0) < USAGE_STALE_MS) continue;
        const row = rows.find((r) => r.sprite === s.name);
        if (!row?.lastRecordedAt || this.o.now() - row.lastRecordedAt > USAGE_STALE_MS) throw new Error(`usage for ${s.name} is stale`);
      }
    } catch (err) {
      this.host.audit('automation-usage-read-failed', { error: String((err as Error).message ?? err).slice(0, 160) });
      this.rows = null;
      return null;
    }
    this.rows = rows;
    this.cents = automationCents(rows, this.o.stack);
    await this.apply(since);
    return rows;
  }

  private async apply(since: number): Promise<void> {
    const max = this.o.maxMonthlyCents;
    const state = this.file.state;
    for (const askId of Object.keys(openCards(this.host))) {
      const m = /^automation-spend-(?:80|100|sprite)-(\d+)/.exec(askId);
      if (m && Number(m[1]) !== since) resolveCard(this.host, askId, 'month-ended');
    }
    if (this.cents >= max * 0.8 && this.cents < max && state.warned80 !== since) {
      state.warned80 = since;
      this.file.save();
      raiseCard(this.host, { askId: `automation-spend-80-${since}`, kind: 'notice', fields: { title: `Cloud automations spent ${dollars(this.cents)} of ${dollars(max)} this month` } });
      this.host.audit('automation-spend-warning', { cents: Math.round(this.cents), max });
    }
    if (this.cents >= max && state.stopped !== since) {
      state.stopped = since;
      this.file.save();
      raiseCard(this.host, { askId: `automation-spend-100-${since}`, kind: 'notice', fields: { title: `Cloud automations reached their ${dollars(max)} monthly budget and stopped` } });
      this.host.audit('automation-spend-stop', { cents: Math.round(this.cents), max });
      await this.stop();
    } else if (this.cents < max && state.stopped === since) {
      // The person raised the limit (a redeploy carries it).
      state.stopped = null;
      this.file.save();
      resolveCard(this.host, `automation-spend-100-${since}`, 'budget-raised');
      this.host.audit('automation-spend-lifted', { cents: Math.round(this.cents), max });
    }
  }

  /** {@link refusal} from the last reading, for a step that cannot wait for one (a prompt run's machine). */
  refusalNow(sprite: string): BudgetRefusal | null {
    if (!this.rows) return { code: 'usage-unknown', reason: 'your cloud host cannot read its usage, so it starts no automation' };
    if (this.stopped) return { code: 'budget', reason: `automations reached their ${dollars(this.o.maxMonthlyCents)} monthly budget` };
    const max = this.o.maxSpriteCents;
    const row = this.rows.find((r) => r.sprite === sprite);
    return max && row && rowCents(row) >= max ? { code: 'sprite-limit', reason: `this automation reached its ${dollars(max)} spend limit for the month` } : null;
  }

  /** Why this automation's Sprite may not start now; null when it may. */
  async refusal(sprite: string): Promise<BudgetRefusal | null> {
    const rows = await this.read();
    if (!rows) return { code: 'usage-unknown', reason: 'your cloud host cannot read its usage, so it starts no automation' };
    if (this.stopped) return { code: 'budget', reason: `automations reached their ${dollars(this.o.maxMonthlyCents)} monthly budget` };
    const max = this.o.maxSpriteCents;
    const row = rows.find((r) => r.sprite === sprite);
    if (!max || !row || rowCents(row) < max) return null;
    const since = monthStart(this.o.now());
    const askId = `automation-spend-sprite-${since}-${sprite}`;
    if (!(askId in openCards(this.host))) {
      raiseCard(this.host, { askId, kind: 'notice', fields: { title: `A cloud automation reached its ${dollars(max)} spend limit for the month` } });
      this.host.audit('automation-spend-sprite-stop', { sprite, max });
    }
    return { code: 'sprite-limit', reason: `this automation reached its ${dollars(max)} spend limit for the month` };
  }
}
