import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOUD_ORCHESTRATOR_GOAL } from '../brightsy/cloud-connect-constants.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToolDescriptions } from '../agents/prompt-budget.js';
import { addLeadMemory, ensureLeadAgent, saveLeadRole } from '../store/lead-agent.js';
import { createGlobalChat } from '../store/global-workspace.js';
import { updateDefaultsSettings } from '../store/app-settings.js';
import type { OrgThread } from './org-tree.js';
import {
  COORDINATOR_TOOL_PLAYBOOK,
  coordinatorSystemPrompt,
  coordinatorToolPlaybook,
  coordinatorTurnReminder,
  coordinatorTurnReminderFor,
  ensureGlobalCoordinatorCwd,
  formatWorkspaceInventory,
} from './coordinator-prompt.js';

describe('coordinator-prompt', () => {
  /** Each boundary: a phrase that names it, and the reason that must sit on the same line. */
  const BOUNDARIES: Array<[string, string, string]> = [
    ['land and purge are human-only', 'Landing (confirm_land) and purge_chat are human-only', 'irreversible'],
    ['no full-display images leave the Mac', 'No full-display screenshot leaves the Mac', 'can show private windows'],
    ['no git in the synthetic cwd', 'Never run git, gh, origin, or entire here, and never git init', 'not a repo'],
    ['draft PRs target origin', 'never `upstream`', 'template remote the person does not own'],
    ['ignore vendor Linear MCP', 'Do not call the Claude Linear MCP', 'hang or flap'],
    ['nested Codex deadlock', 'Nested Codex can deadlock', '~/.codex locks'],
  ];

  /**
   * Boundaries that live in the tool that acts, which every orchestrator gets
   * (including a Cursor run that may not load AGENTS.md, and an app outside
   * Sideboard). AGENTS.md and the turn reminder do not restate them.
   */
  const TOOL_BOUNDARIES: Array<[string, string, RegExp]> = [
    // Same rule as the worktree directive: the task or the person says to merge; green CI alone is not a reason.
    ['merge only when told to', 'ask_git', /action=merge only when the task or the person says to[^.]*green CI[^.]*not a reason[^.]*ships to everyone/],
    ['parentChatId is never invented', 'create_workspace', /Never invent or reuse a uuid: a wrong id detaches the child/],
    ['ask_user only for a real choice', 'ask_user', /Call only when work is blocked on choosing among a few concrete options/],
    ['viewer context needs confirmation', 'update_viewer_context', /Never call until the user confirmed/],
    ['max threads cap', 'create_workspace', /Max orchestration threads/],
    ['account defaults', 'create_workspace', /Usually omit\. Sideboard uses Account default agent/],
    ['other orchestrators', 'send_to_chat', /Do not steer or wake another orchestrator[^.]*running its own plan/],
    ['review-write gate', 'github_comment', /After a review, call this only when the person asked to post: the author sees it immediately/],
  ];

  const count = (text: string, phrase: string) => text.split(phrase).length - 1;

  it.each(BOUNDARIES)('states the %s boundary once, with its reason', (_name, phrase, reason) => {
    expect(count(COORDINATOR_TOOL_PLAYBOOK, phrase)).toBe(1);
    const line = COORDINATOR_TOOL_PLAYBOOK.split('\n').find((l) => l.includes(phrase));
    expect(line).toContain(reason);
  });

  /** Parsed once: the scan walks every mcp/*.ts source. */
  const { byTool } = renderToolDescriptions();

  it.each(TOOL_BOUNDARIES)('keeps the %s boundary in the %s description only', (_name, tool, rule) => {
    expect(byTool[tool]).toMatch(rule);
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(rule);
    expect(coordinatorTurnReminder({ parentId: 'm-1', goal: 'Phone sync' })).not.toMatch(rule);
  });

  it('states goals and completion criteria, not Typical-flow recipes', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('A task is done when');
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toContain('Typical flow');
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(/\b(MUST|CRITICAL|IMPORTANT|ALWAYS|NEVER)\b/);
    expect(count(COORDINATOR_TOOL_PLAYBOOK, 'loop wait_for_turn while stillRunning')).toBe(1);
    // A manager ends its turn and is woken; the loop is only for a reply posted to Slack or the cloud.
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('After dispatching, end your turn: a worker that finishes, fails, or asks wakes you.');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Use wait_for_turn only for a short wait whose result your next step needs.');
    const loopLine = COORDINATOR_TOOL_PLAYBOOK.split('\n').find((l) => l.includes('loop wait_for_turn while stillRunning'));
    expect(loopLine).toMatch(/Slack or cloud reply[^.]*sends nothing later[^.]*there, loop wait_for_turn while stillRunning/);
  });

  it('keeps the dispatch, brief, claim-check, and review-loop intent', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'give the task to one worker chat with send_to_chat. Do not open a second chat for the same task while that one is queued or running.',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('The first send for a new task is the brief');
    // Sideboard writes the brief (threads/task-brief.ts); the worker is not told to.
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Sideboard saves that first send as the workspace\'s `.context/brief.md`');
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(/save it unchanged/);
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('request_review attaches it');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('a claim the worker could not have measured is not a fact');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('A finished turn is not shipped');
    // One final review, not a stacked simplify pass + review (Unhobbling: redundant review steps).
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(
      /Review loop, for a change that adds or changes behavior: .*request_review once the PR is up, so the reviewed code is the code that ships/,
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(/simplify pass/);
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('send_to_chat the worker (not the reviewer) only the findings that hold up');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('The worker who heard it writes it down first.');
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(
      /search_chats shows the same correction in two or more chats, send_to_chat one worker .* following `\/skill-improver`/,
    );
  });

  it("treats the workflow as a default the repo or the person can override, but not the Boundaries", () => {
    const lines = COORDINATOR_TOOL_PLAYBOOK.split('\n');
    const line = lines.find((l) => l.includes("Sideboard's default"));
    expect(count(COORDINATOR_TOOL_PLAYBOOK, "Sideboard's default")).toBe(1);
    expect(line).toMatch(/^Everything but these Boundaries/);
    expect(lines.indexOf(line!)).toBeGreaterThan(lines.indexOf('## Boundaries'));
    expect(lines.indexOf(line!)).toBeLessThan(lines.indexOf('## Fleet'));
    // The coordinator never reads the target repo's AGENTS.md, so repo rules reach it through the worker.
    expect(line).toMatch(/the person or the repo rules a worker reports differ, follow them/);
    const review = lines.find((l) => l.startsWith('Review loop'));
    expect(review).toMatch(/follow the repo's review rules the worker reports; otherwise request_review/);
    // No autonomy dial: the playbook names no merge, post, comment, or image setting.
    expect(line).not.toMatch(/settings still hold/);
  });

  it('maps review asks to PRs and finding work to showing options', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(/"tickets to review" means PRs \(list_prs\)/);
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Show the options and stop');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('find me work and start it');
  });

  it('leaves tool behavior to the tool descriptions', () => {
    // failureClass (wait_for_turn), queue=review / updatedSince (list_prs / list_issues),
    // plan gating (set_plan / execute_plan), run-script ports (run_dev_script).
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(
      /failureClass|queue=review|updatedSince|agreed: true|localhost:3000|costUsd is that turn/,
    );
  });

  it('keeps peers and sub-orchestrators', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Top-level orchestrators are peers');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('start from list_org');
    // send_to_chat owns the steer rule, and names ownedBy and note_orchestrator.
    expect(byTool.send_to_chat).toMatch(/ownedBy[^.]*note_orchestrator/);
    // create_orchestrator's description says when to use it, in the playbook's terms.
    expect(byTool.create_orchestrator).toMatch(/multi-step workstream[^.]*multi-PR feature/);
    expect(byTool.create_orchestrator).toMatch(/single change goes to a workspace/);
    expect(byTool.create_orchestrator).toMatch(/goal, why, and done when/);
    expect(byTool.create_orchestrator).toMatch(/cannot drive workspaces you already own/);
    expect(byTool.create_orchestrator).not.toMatch(/only when the user explicitly asks/);
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(/Triage, status, reading, and answers you do yourself/);
  });

  it('makes a top-level orchestrator a manager that delegates, not a worker', () => {
    const line = COORDINATOR_TOOL_PLAYBOOK.split('\n').find((l) => l.startsWith('A top-level orchestrator is a manager'));
    expect(count(COORDINATOR_TOOL_PLAYBOOK, 'manager, not a worker')).toBe(1);
    expect(line).toMatch(/stay free for the next issue/);
    expect(line).toMatch(/A single change goes to a workspace;/);
    expect(line).toMatch(/multi-step workstream \(an audit, a rotation, a migration, an incident track, a multi-PR feature\) goes to a sub-orchestrator \(create_orchestrator\)/);
    expect(line).toMatch(/brief it can act on alone: goal, why, done when/);
    expect(line).toMatch(/Delegate anything over a few minutes of tool calls/);
    expect(line).toMatch(/cannot drive workspaces you already own/);
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(/Triage, decisions, merges, the plan, and status you keep/);
    // It sits in Fleet, with no new section.
    const lines = COORDINATOR_TOOL_PLAYBOOK.split('\n');
    expect(lines.indexOf(line!)).toBeGreaterThan(lines.indexOf('## Fleet'));
    expect(lines.indexOf(line!)).toBeLessThan(lines.indexOf('## Getting work done'));
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toMatch(/Chief of Staff/);
  });

  const prevData = process.env.SIDEBOARD_APP_DATA;
  const prevVault = process.env.SIDEBOARD_SECRET_VAULT;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-coord-prompt-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    if (prevVault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    else process.env.SIDEBOARD_SECRET_VAULT = prevVault;
    rmSync(dataDir, { recursive: true, force: true });
  });
  it('gives the lead agent its role and memory each turn, and no other orchestrator', () => {
    const lead = ensureLeadAgent(createGlobalChat) as unknown as OrgThread;
    // Same goal text a lead once used: identity comes from the record, not from goal or title.
    const other = createGlobalChat({ agent: 'claude', title: 'Lead', sourceRef: 'Ship it' }) as unknown as OrgThread;
    saveLeadRole('Engineering lead for the app repo');
    addLeadMemory('Prefers draft PRs');

    const forLead = coordinatorTurnReminderFor(lead, () => null);
    expect(forLead).toContain('Engineering lead for the app repo');
    expect(forLead).toContain('- Prefers draft PRs');
    expect(forLead).not.toContain('Goal / title');

    // A later write reaches the next turn (read fresh, so a resumed session sees it).
    addLeadMemory('Ships on Fridays');
    expect(coordinatorTurnReminderFor(lead, () => null)).toContain('- Ships on Fridays');

    const forOther = coordinatorTurnReminderFor(other, () => null);
    expect(forOther).not.toContain('lead_memory');
    expect(forOther).not.toContain('Engineering lead');
    expect(forOther).toContain('- Goal / title: Ship it');
  });

  it('formats workspace inventory with optional github slug', () => {
    expect(formatWorkspaceInventory([])).toBe('(no registered workspaces)');
    expect(
      formatWorkspaceInventory([
        {
          name: 'sideboard',
          path: '/Users/me/sideboard',
          addedAt: '2026-01-01T00:00:00.000Z',
          githubSlug: 'acme/sideboard',
        },
        {
          name: 'brightsy-ai',
          path: '/Users/me/brightsy-ai',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
    ).toBe(
      [
        '- sideboard: /Users/me/sideboard  github:acme/sideboard',
        '- brightsy-ai: /Users/me/brightsy-ai',
      ].join('\n'),
    );
    expect(
      formatWorkspaceInventory([
        {
          name: 'sideboard',
          path: '/Users/me/sideboard',
          addedAt: '2026-01-01T00:00:00.000Z',
          githubSlug: 'acme/sideboard',
          originRemote: { forge: 'github', host: 'github.com', slug: 'acme/sideboard' },
        },
        {
          name: 'notes',
          path: '/Users/me/notes',
          addedAt: '2026-01-01T00:00:00.000Z',
          originRemote: { forge: 'cursor', host: 'origin.cursor.com', slug: 'acme/notes' },
        },
      ]),
    ).toBe(
      [
        '- sideboard: /Users/me/sideboard  github:acme/sideboard',
        '- notes: /Users/me/notes  cursor:acme/notes',
      ].join('\n'),
    );
  });

  it('appends project context on workspace inventory lines', async () => {
    const { updateDefaultsSettings, updateProjectProfileSettings } = await import(
      '../store/app-settings.js'
    );
    updateDefaultsSettings({ notes: 'assignee=me' });
    updateProjectProfileSettings('/Users/me/sideboard', {
      notes: 'design-review only',
    });
    expect(
      formatWorkspaceInventory([
        {
          name: 'sideboard',
          path: '/Users/me/sideboard',
          addedAt: '2026-01-01T00:00:00.000Z',
          githubSlug: 'acme/sideboard',
        },
      ]),
    ).toContain('context:design-review only');
    expect(
      formatWorkspaceInventory([
        {
          name: 'sideboard',
          path: '/Users/me/sideboard',
          addedAt: '2026-01-01T00:00:00.000Z',
          githubSlug: 'acme/sideboard',
        },
      ]),
    ).toContain('design-review only');
  });

  it('first-turn prompt is audience + inventory, not the fleet playbook', () => {
    const prompt = coordinatorSystemPrompt({
      goal: 'Ship the feature',
      parentId: 'parent-1',
      audience: 'desktop',
      workspaces: [
        {
          name: 'sideboard',
          path: '/Users/me/sideboard',
          addedAt: '2026-01-01T00:00:00.000Z',
          githubSlug: 'acme/sideboard',
        },
      ],
    });
    expect(prompt).toContain('orchestration agent');
    expect(prompt).toContain('Ship the feature');
    // The chat id is per-turn state in the turn reminder.
    expect(prompt).not.toContain('parent-1');
    expect(prompt).toContain('github:acme/sideboard');
    expect(prompt).toContain('AGENTS.md');
    expect(prompt).toContain('CLAUDE.md');
    expect(prompt).not.toContain('Typical flow (existing)');
    expect(prompt).not.toContain('force_stop: true');
    expect(prompt).not.toContain('Greenfield (new app / new GitHub repo)');
    expect(prompt).not.toContain(COORDINATOR_TOOL_PLAYBOOK.slice(0, 80));
  });

  it('slack audience tells the coordinator not to sign the destination name', () => {
    const prompt = coordinatorSystemPrompt({
      goal: 'Ship the feature',
      parentId: 'parent-1',
      audience: 'slack',
      workspaces: [],
    });
    expect(prompt).toContain('Slack DM or @mention');
    expect(prompt).toContain('Do not prefix that name yourself');
    expect(prompt).toContain('Do not say you will get back to them later');
    expect(prompt).toContain('Slack mrkdwn');
    expect(prompt).toContain('**bold**');
    expect(prompt).toContain('*text*');
  });

  it('cloud audience keeps Brightsy reply framing', () => {
    const prompt = coordinatorSystemPrompt({
      goal: CLOUD_ORCHESTRATOR_GOAL,
      parentId: 'parent-1',
      audience: 'cloud',
      workspaces: [],
    });
    expect(prompt).toContain('Brightsy cloud agent');
    expect(prompt).toContain('AGENTS.md');
    expect(prompt).not.toContain('Coordinator home repo');
  });

  it('turn reminder is a short identity line, not the fleet playbook', () => {
    const text = coordinatorTurnReminder({
      parentId: 'abc-123',
      goal: 'Cloud-connected Sideboard orchestrator',
    });
    expect(text).toContain('synthetic, empty cwd');
    expect(text).toContain('abc-123');
    expect(text).toContain('Your orchestration chat id');
    expect(text).toContain('parentChatId="abc-123"');
    expect(text).toContain('AGENTS.md');
    expect(text).toContain('Account defaults for create_workspace');
    expect(text).not.toContain('Typical flow (existing)');
    expect(text).not.toContain('force_stop: true');
    expect(text).not.toContain('add_project');
    expect(text).not.toContain('set_caffeinate');
    // Per-turn state only; rules live once in AGENTS.md or the tool that acts.
    expect(text.length).toBeLessThan(500);
  });

  it('turn reminder carries state, not rules that AGENTS.md already states', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', goal: 'Phone sync' });
    expect(text).not.toMatch(/Never invent|Wake no one|taskState|Chief of Staff|create_orchestrator/);
    // Listed in AGENTS.md (Fleet, Replies) and the merge rule's home is ask_git.
    expect(text).not.toMatch(/list_org|list_board|sideboard:\/\/chat|[Mm]erge/);
  });

  it('turn reminder carries pending peer notes when given', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', peerNotes: 'Peer notes from other orchestrators (1) — x' });
    expect(text.endsWith('Peer notes from other orchestrators (1) — x')).toBe(true);
  });

  it('turn reminder names the orchestrator this chat reports to', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', reportsTo: 'Reviews orchestrator' });
    expect(text).toContain('You are a sub-orchestrator reporting to Reviews orchestrator.');
    expect(coordinatorTurnReminder({ parentId: 'top-1' })).not.toContain('reporting to');
  });

  it('writes CLAUDE.md and AGENTS.md into the global cwd', () => {
    const prev = process.env.SIDEBOARD_APP_DATA;
    const root = mkdtempSync(join(tmpdir(), 'sb-global-cwd-'));
    process.env.SIDEBOARD_APP_DATA = root;
    try {
      const cwd = ensureGlobalCoordinatorCwd({
        orchestratorThreadId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      });
      const claude = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8');
      const agents = readFileSync(join(cwd, 'AGENTS.md'), 'utf8');
      expect(claude).toBe('@AGENTS.md\n');
      expect(agents).toContain('# Sideboard Orchestration');
      expect(agents).toContain('oversees worktree agents');
      expect(agents).toContain('which is normal');
      expect(agents).toContain('parentChatId="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"');
      expect(agents).toContain(COORDINATOR_TOOL_PLAYBOOK);
      expect(agents).toContain('Account defaults for create_workspace: agent=');
      expect(agents).toContain('## New repos');
      expect(agents).toContain('add_project');
      // Every boundary, once, in the file the agent actually loads.
      for (const [, phrase] of BOUNDARIES) expect(count(agents, phrase)).toBe(1);
      expect(agents).not.toContain('Typical flow');

      // The older all-caps id line still seeds the id on a reconcile rewrite.
      writeFileSync(
        join(cwd, 'AGENTS.md'),
        'YOUR orchestration chat id is `bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee`.\n',
      );
      ensureGlobalCoordinatorCwd();
      expect(readFileSync(join(cwd, 'AGENTS.md'), 'utf8')).toContain('bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee');
      ensureGlobalCoordinatorCwd({ orchestratorThreadId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });

      // reconcile-style rewrite without an id must keep the prior uuid
      ensureGlobalCoordinatorCwd();
      const agents2 = readFileSync(join(cwd, 'AGENTS.md'), 'utf8');
      expect(agents2).toContain('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    } finally {
      if (prev === undefined) delete process.env.SIDEBOARD_APP_DATA;
      else process.env.SIDEBOARD_APP_DATA = prev;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the waiting-child line follows Settings → Agents "Orchestrators answer their workers\' questions"', () => {
    const today = 'A child waiting on the person (input-required, blockedReason) needs the person, not a check-in from you.';
    expect(coordinatorToolPlaybook(false)).toBe(COORDINATOR_TOOL_PLAYBOOK);
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(today);
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toContain('answer_ask');
    const on = coordinatorToolPlaybook(true);
    expect(on).not.toContain(today);
    expect(on).not.toMatch(/autonomy dial/);
    expect(on).toMatch(/answer it yourself with answer_ask, unless it is marked forPerson; that, and plan approval, need the person/);

    const prev = process.env.SIDEBOARD_APP_DATA;
    const root = mkdtempSync(join(tmpdir(), 'sb-global-cwd-answers-'));
    process.env.SIDEBOARD_APP_DATA = root;
    try {
      const read = () => readFileSync(join(ensureGlobalCoordinatorCwd(), 'AGENTS.md'), 'utf8');
      expect(read()).toContain(today);
      updateDefaultsSettings({ orchestratorsAnswerAsks: true });
      expect(read()).toContain(on);
      updateDefaultsSettings({ orchestratorsAnswerAsks: false });
      expect(read()).toContain(today);
    } finally {
      if (prev === undefined) delete process.env.SIDEBOARD_APP_DATA;
      else process.env.SIDEBOARD_APP_DATA = prev;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
