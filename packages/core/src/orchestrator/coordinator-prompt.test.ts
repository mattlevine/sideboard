import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOUD_ORCHESTRATOR_GOAL } from '../brightsy/cloud-connect-constants.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COORDINATOR_TOOL_PLAYBOOK,
  coordinatorSystemPrompt,
  coordinatorTurnReminder,
  ensureGlobalCoordinatorCwd,
  formatWorkspaceInventory,
} from './coordinator-prompt.js';

describe('coordinator-prompt', () => {
  it('assigns one worker and does not retry auth or quota', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Dispatch —');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'A second send_to_chat joins that prompt only while it is still queued',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Read failureClass on a failed turn');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'Auth, quota, and a model that refused are not a retry',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('A finished turn is not shipped');
  });

  it('checks a worker claim before relaying it', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'Before you relay a worker\'s "done", "CI green", or any number or measurement to the user, check it against get_pr_checks, get_diff, or the source it cites',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'a claim the worker could not have measured is not a fact',
    );
  });

  it('briefs a new task into .context/brief.md that review and later chats can read', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'The first send for a new task is the brief: what to change, what the user already decided, what to read first, and where to test.',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('save it unchanged to `.context/brief.md` before it starts');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('request_review attaches it');
  });

  it('runs a review loop: simplify, review, then send the findings that hold up to the worker', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(
      /Review loop, for a change that adds or changes behavior .* once the worker reports its PR, ask the worker for a simplify pass .* then request_review so the reviewed code is the code that ships/,
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'check each blocking finding against the code yourself and send_to_chat the worker (not the reviewer) only the findings that hold up',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('before you tell the user the PR is ready');
  });

  it('confirms a cross-agent miss with search_chats, then dispatches one worker to /skill-improver', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('The worker who heard it writes it down first.');
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(
      /search_chats shows the same correction in two or more chats, send_to_chat one worker .* following `\/skill-improver`/,
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toContain('no Sideboard tool hands that chat to a later run');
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
    expect(prompt).toContain('parent-1');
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
    expect(prompt).toContain('ALL registered workspaces');
    expect(prompt).toContain('synthetic and empty on purpose');
    expect(prompt).not.toContain('Coordinator home repo');
  });

  it('turn reminder is a short identity line, not the fleet playbook', () => {
    const text = coordinatorTurnReminder({
      parentId: 'abc-123',
      goal: 'Cloud-connected Sideboard orchestrator',
    });
    expect(text).toContain('oversee worktree agents');
    expect(text).toContain('synthetic empty cwd');
    expect(text).toContain('abc-123');
    expect(text).toContain('YOUR orchestration chat id');
    expect(text).toContain('parentChatId="abc-123"');
    expect(text).toContain('AGENTS.md');
    expect(text).toContain('list_board');
    expect(text).toContain('list_chats');
    expect(text).toContain('sideboard://chat/');
    expect(text).toContain('Merge only if the user asked');
    expect(text).toContain('If children are idle, read get_turn_result and reply now');
    expect(text).not.toContain('Typical flow (existing)');
    expect(text).not.toContain('force_stop: true');
    expect(text).not.toContain('add_project');
    expect(text).not.toContain('set_caffeinate');
    // One short peer line (fleet, ownership, no waking) rides on every turn; the rest is AGENTS.md.
    expect(text.length).toBeLessThan(1050);
  });

  it('turn reminder makes every orchestrator a peer: fresh list_org, notes, ownership, no waking', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', goal: 'Phone sync' });
    expect(text).toContain('Peers: list_org (fresh)');
    expect(text).toContain('Not your workspace → note_orchestrator its owner');
    expect(text).toContain('Wake no one unless asked');
    expect(text).not.toMatch(/Chief of Staff|reporting to|create_orchestrator/);
  });

  it('turn reminder carries pending peer notes when given', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', peerNotes: 'Peer notes from other orchestrators (1) — x' });
    expect(text.endsWith('Peer notes from other orchestrators (1) — x')).toBe(true);
  });

  it('fleet playbook documents peers, list_org, note_orchestrator and ownership', () => {
    const playbook = COORDINATOR_TOOL_PLAYBOOK;
    expect(playbook).toContain('list_org');
    expect(playbook).toContain('note_orchestrator');
    expect(playbook).toContain('never starts or steers a turn');
    expect(playbook).toContain('Wake another orchestrator with send_to_chat only when the user asks');
    expect(playbook).toContain('ownedBy');
    expect(playbook).not.toMatch(/Chief of Staff/);
  });

  it('playbook keeps create_orchestrator for an explicit ask', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(/create_orchestrator — a sub-orchestrator .* only when the user explicitly asks/);
  });

  it('turn reminder names the orchestrator this chat reports to', () => {
    const text = coordinatorTurnReminder({ parentId: 'm-1', reportsTo: 'Reviews orchestrator' });
    expect(text).toContain('You are a sub-orchestrator reporting to Reviews orchestrator.');
    expect(coordinatorTurnReminder({ parentId: 'top-1' })).not.toContain('reporting to');
  });

  it('fleet playbook documents orchestrators', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('create_orchestrator');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('list_org');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('sub-orchestrator');
  });

  it('fleet playbook tells coordinators how to read child spend', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('costUsd');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('not the Claude session total');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('taskState');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('input-required');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'If stillRunning, text and usage are empty (they would be the previous turn)',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(/get_chat.*usage/s);
    expect(COORDINATOR_TOOL_PLAYBOOK).toMatch(/get_turn_result.*usage/s);
  });

  it('fleet playbook maps review-inbox asks to list_prs, not tickets', () => {
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('list_prs(queue=review, limit=N)');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('do not use it for that review-inbox ask');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('engineering-team');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Settings → Agents / Projects context');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('eng-review');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Find work:');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('updatedSince');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Ticket updates:');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('update_viewer_context');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('scope=project');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('repoPath from list_projects');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('confirmed=true');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'A workspace is one isolated checkout and can have many agent chats',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Do not treat a workspace as one agent');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'To put another agent on that checkout, fork_chat',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Max orchestration threads');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain(
      'fork_chat on an existing checkout does not use a slot',
    );
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('never pass your own agent or agent=cursor');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('CURSOR_API_KEY');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('find me work and start it');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Show the options');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Do not call Claude Linear MCP');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('flap');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('github_*');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('abletime_*');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Do not tell the child to ask_user after the review');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('or after a review');
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toContain('Post this review');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('do not tell the child to comment');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('notify_orchestrator');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('list_archive');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('search_chats');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('archive_workspace');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('restore_workspace');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('workspace-live');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('set_workspace_tags');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('list_order');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('show_plan');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('The Orchestration row in the sidebar');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('set_plan');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('execute_plan');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('Do not start a step listed under Do not start');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('An edge line marked merge is a merge hold');
    expect(COORDINATOR_TOOL_PLAYBOOK).not.toContain('marks that step waiting');
    expect(COORDINATOR_TOOL_PLAYBOOK).toContain('same tags');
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
      expect(agents).toContain('Orchestration');
      expect(agents).toContain('create_workspace');
      expect(agents).toContain('Do not pass your own agent or `agent=cursor`');
      expect(agents).toContain('Settings → Default agent');
      expect(agents).toContain('oversee worktree agents');
      expect(agents).toContain('normal');
      expect(agents).toContain('add_project');
      expect(agents).toContain('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      expect(agents).toContain('parentChatId="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"');
      expect(agents).toContain(COORDINATOR_TOOL_PLAYBOOK.slice(0, 80));
      expect(agents).toContain('list_board');
      expect(agents).toContain('start_board_card');
      expect(agents).toContain('Typical flow (Home board)');
      expect(agents).toContain('Typical flow (find work)');
      expect(agents).toContain('show the options');
      expect(agents).toContain('find me work and start it');
      expect(agents).toContain('Never wait on Claude Linear MCP');
      expect(agents).toContain('Typical flow (review inbox)');
      expect(agents).toContain('list_prs(queue=review, limit=N)');
      expect(agents).toContain('do not ask_user after it');
      expect(agents).not.toContain('Post this review');
      expect(agents).toContain('force_stop: true');
      expect(agents).toContain('does not stop it');
      expect(agents).toContain('Greenfield');
      expect(agents).toContain('ask_git');
      expect(agents).toContain('get_pr_checks');
      expect(agents).toMatch(/If the user gave a goal/);
      expect(agents).toContain('set_caffeinate');
      expect(agents).toContain('create_schedule');
      expect(agents).toContain('phone remote');
      expect(agents).toContain('Sideboard MCP');
      expect(agents).toMatch(/Prefer official CLIs/);
      expect(agents).toMatch(/needsAuth/);
      expect(agents).toMatch(/native CLI/);
      expect(agents).toMatch(/Do not add vendor MCPs/);
      expect(agents).toMatch(/stop_job/);
      expect(agents).toMatch(/write CLI output to `\.context\/cli\/`/);
      expect(agents).toMatch(/Claude \/ Cursor \/ Codex \/ OpenCode/);
      expect(agents).toContain('ask_user');
      expect(agents).toContain('taskState');
      expect(agents).toMatch(/failed = error\/broken/);
      expect(agents).toContain('.claude/skills/');
      expect(agents).toContain('/long-running');
      expect(agents).toContain('/repo-listeners');
      expect(agents).toContain('graph-engineering');
      expect(agents).toContain('/graph-engineering');
      expect(agents).toContain('/skill-improver');
      expect(agents).toMatch(/Do not use `\.sideboard\/skills\//);
      expect(agents).toContain('only if the user explicitly asked');
      expect(agents).not.toContain('when ready) ask_git merge');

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
});
