import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPhoneOrchestration } from '../remote/phone-create.js';
import { resolveLeadAgent } from '../store/lead-agent.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { Orchestrator } from './orchestrator.js';
import { sendToLead } from './lead-route.js';

describe('sendToLead', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-route-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(String(id))!);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('queues the goal on the lead, creating it on first use', async () => {
    const send = vi.mocked(Orchestrator.prototype.send);
    const thread = await sendToLead({ goal: 'ship the fix' });
    expect(resolveLeadAgent()?.id).toBe(thread.id);
    expect(send).toHaveBeenCalledWith(thread.id, 'ship the fix', { followUp: 'queue' });
  });

  it('applies the Plan and autonomy chosen with a phone request to the lead', async () => {
    const opened = await createPhoneOrchestration({ goal: 'plan the migration', planMode: true, autonomy: 'default' });
    const lead = readThread(opened.chat.id)!;
    expect(lead.id).toBe(resolveLeadAgent()?.id);
    expect(lead.planMode).toBe(true);
    expect(lead.autonomy).toBe('default');
    // A later request without those choices leaves them as they are.
    updateThread(lead.id, { planMode: true });
    await sendToLead({ goal: 'next' });
    expect(readThread(lead.id)?.planMode).toBe(true);
  });
});
