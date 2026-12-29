/**
 * The runs this Mac has started for cloud automations and the host has not yet
 * heard the end of, on disk so a restart reports them
 * (docs/system/cloud-automations-claims.md). Ids and times only.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writePrivateFile } from '../../store/private-file.js';
import { MAX_AUTOMATION_RUNS, type AutomationRunEnd, type AutomationRunReport } from './wire.js';

type Row = {
  run: string;
  id: string;
  due: number | null;
  manual?: true;
  startedAt: number;
  /** The app run that started it. */
  boot: string;
  end?: AutomationRunEnd;
};

type File = {
  v: 1;
  /** The host has said it runs automations. Kept, so a launch with no connection still asks before it fires. */
  listed: boolean;
  runs: Row[];
};

const KEPT = Math.min(200, MAX_AUTOMATION_RUNS);

export function macAutomationsPath(dir: string): string {
  return join(dir, 'automation-runs.json');
}

export class MacRunLedger {
  private file: File;

  constructor(
    private readonly dir: () => string,
    readonly boot: string = randomBytes(12).toString('hex'),
  ) {
    this.file = this.read();
    // Left going by an earlier app run: whether it ran to its end is not known.
    let cut = false;
    for (const row of this.file.runs) {
      if (row.end || row.boot === boot) continue;
      row.end = 'unknown';
      cut = true;
    }
    if (cut) this.save();
  }

  private read(): File {
    const path = macAutomationsPath(this.dir());
    try {
      const parsed = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<File>) : null;
      return { v: 1, listed: parsed?.listed === true, runs: Array.isArray(parsed?.runs) ? parsed.runs : [] };
    } catch {
      return { v: 1, listed: false, runs: [] };
    }
  }

  private save(): void {
    const path = macAutomationsPath(this.dir());
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writePrivateFile(tmp, `${JSON.stringify(this.file)}\n`);
    renameSync(tmp, path);
  }

  get listed(): boolean {
    return this.file.listed;
  }

  setListed(listed: boolean): void {
    if (this.file.listed === listed) return;
    this.file.listed = listed;
    this.save();
  }

  get pending(): number {
    return this.file.runs.length;
  }

  start(row: { run: string; id: string; due: number | null; manual: boolean }, at: number): void {
    const { manual, ...rest } = row;
    this.file.runs = [...this.file.runs, { ...rest, ...(manual ? { manual: true as const } : {}), startedAt: at, boot: this.boot }].slice(-KEPT);
    this.save();
  }

  end(run: string, end: AutomationRunEnd): void {
    const row = this.file.runs.find((r) => r.run === run);
    if (!row || row.end) return;
    row.end = end;
    this.save();
  }

  /** The host has the end of these. */
  drop(runs: ReadonlySet<string>): void {
    const next = this.file.runs.filter((r) => !runs.has(r.run));
    if (next.length === this.file.runs.length) return;
    this.file.runs = next;
    this.save();
  }

  reports(now: number): AutomationRunReport[] {
    return this.file.runs.map((r) => ({ run: r.run, id: r.id, due: r.due, ago: Math.max(0, now - r.startedAt), ...(r.manual ? { manual: r.manual } : {}), ...(r.end ? { end: r.end } : {}) }));
  }
}
