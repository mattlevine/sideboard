import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { looksLikeDeferredDonePromise } from '../mcp/wait-for-job.js';
import {
  formatArtifactDirective,
  formatLongRunningDirective,
  formatLongRunningReminder,
  formatPrGateDirective,
  formatProcessGuideDirective,
  formatRenameBranchDirective,
  formatUiReminder,
  formatIssueToolsDirective,
  formatIssueToolsReminder,
  formatClaudeSubagentReminder,
  claudeSubagentTurnReminder,
  formatWorktreeDirective,
  formatConnectedOrchestratorReminder,
  formatWorktreeReminder,
  issueTicketFromThread,
  mentionsPrGoal,
} from './instructions.js';

describe('formatArtifactDirective', () => {
  it('points agents at present_artifact, present_schema, present_files, ask_user, and html fences', () => {
    const text = formatArtifactDirective();
    expect(text).toMatch(/present_artifact/);
    expect(text).toMatch(/present_schema/);
    expect(text).toMatch(/present_files/);
    expect(text).toMatch(/ask_user/);
    expect(text).toMatch(/notify_orchestrator/);
    expect(text).toMatch(/blocked on choosing|concrete options/i);
    expect(text).toMatch(/hello|greetings/i);
    expect(text).toMatch(/tagged `html`/);
    expect(text.length).toBeLessThan(2_100);
    expect(text).toMatch(/type=log/);
    expect(text).toMatch(/new lines only|append/i);
    expect(text).toMatch(/never say artifacts, the CMS UI, or the Files column are unavailable/i);
    expect(text).toMatch(/Do not unprompted-duplicate|markdown table/i);
    expect(text).toMatch(/editable|asks for an editable/i);
    expect(text).toMatch(/sideboard:\/\/artifact\//);
    expect(text).toMatch(/sideboard:\/\/file\//);
  });
});

describe('formatUiReminder', () => {
  it('reminds resumed turns about the side column and ask_user picker', () => {
    const text = formatUiReminder();
    expect(text).toMatch(/present_artifact/);
    expect(text).toMatch(/present_schema/);
    expect(text).toMatch(/present_files/);
    expect(text).toMatch(/ask_user/);
    expect(text).toMatch(/notify_orchestrator/);
    expect(text).toMatch(/hello|check-in|what next/i);
    expect(text).toMatch(/reply in chat/i);
    expect(text).toMatch(/Do not say artifacts\/CMS UI are unavailable/i);
    expect(text).toMatch(/markdown table is enough|present_schema if they ask to edit/i);
    expect(text).toMatch(/not both for the same document/i);
    expect(text).toMatch(/type=log appends/);
    expect(text).toMatch(/sideboard:\/\/artifact\//);
    expect(text).toMatch(/sideboard:\/\/file\//);
    expect(text).toMatch(/run_dev_script/);
    expect(text).toMatch(/get_run_log/);
    expect(text).toMatch(/SIDEBOARD_PORT/);
    expect(text).toMatch(/never guess :3000/);
    expect(text).toMatch(/preview=window/);
    expect(text).toMatch(/Electron/);
  });
});

describe('formatLongRunningDirective', () => {
  it('tells every worktree agent to detach, wait, and log', () => {
    const text = formatLongRunningDirective({
      scriptPath: '/abs/detached-job.js',
    });
    expect(text).toMatch(/Long-running jobs/);
    expect(text).toContain('node "/abs/detached-job.js"');
    expect(text).toMatch(/start <id>/);
    expect(text).toMatch(/wait_for_job/);
    expect(text).toMatch(/present_artifact/);
    expect(text).toMatch(/type=log/);
    expect(text).toMatch(/\/long-running/);
    expect(text).toMatch(/never ask the human to poll/);
    expect(text).toMatch(/Stay in the loop/i);
    expect(text).toMatch(/stop_job/);
    expect(text).toMatch(/hanging|wrong thing/);
    expect(text).toMatch(/\.context\/\.sideboard\/detached-jobs/);
    expect(text).toMatch(/run_dev_script/);
    expect(text).toMatch(/stop_dev_script/);
    expect(text).toMatch(/get_run_log/);
    expect(text).toMatch(/Dev button/);
    expect(text).toMatch(/preview|SIDEBOARD_PORT/);
    expect(text).toMatch(/:3000/);
    expect(text).toMatch(/Electron|preview=window/);
    expect(looksLikeDeferredDonePromise(text)).toBe(false);
  });
});

describe('formatLongRunningReminder', () => {
  it('repeats the helper path so resume still works', () => {
    const text = formatLongRunningReminder({
      scriptPath: '/abs/detached-job.js',
    });
    expect(text).toContain('node "/abs/detached-job.js"');
    expect(text).toMatch(/wait_for_job/);
    expect(text).toMatch(/present_artifact type=log/);
    expect(text).toMatch(/stop_job/);
    expect(text).toMatch(/let the user know later/);
    expect(text).toMatch(/native CLI Task/);
    expect(text).toMatch(/run_dev_script/);
    expect(text).toMatch(/stop_dev_script/);
    expect(text).toMatch(/get_run_log/);
    expect(text).toMatch(/SIDEBOARD_PORT|:3000/);
    expect(looksLikeDeferredDonePromise(text)).toBe(false);
  });

  it('names the live Dev URL when a run script is already up', () => {
    const text = formatLongRunningReminder({
      scriptPath: '/abs/detached-job.js',
      activeRuns: [{ scriptName: 'dev', port: 49152 }],
    });
    expect(text).toContain('http://localhost:49152');
    expect(text).toMatch(/do not guess :3000/);
    expect(text).toMatch(/Open that URL/);
  });

  it('names the Electron window when preview=window', () => {
    const text = formatLongRunningReminder({
      scriptPath: '/abs/detached-job.js',
      activeRuns: [{ scriptName: 'dev', port: 5173, preview: 'window' }],
    });
    expect(text).toContain('http://localhost:5173');
    expect(text).toMatch(/Electron window/);
    expect(text).not.toMatch(/Open that URL \(browser/);
  });
});

describe('formatPrGateDirective', () => {
  it('enters a watch-fix-push loop only when a goal is given', () => {
    const text = formatPrGateDirective();
    expect(text).toMatch(/If a goal is given/);
    expect(text).toMatch(/not after every push/);
    expect(text).toMatch(/watch-fix-push/);
    expect(text).toMatch(/Greptile 5\/5/);
    expect(text).toMatch(/third-party PR review/);
    expect(text).toMatch(/Acknowledge it/);
    expect(text).not.toMatch(/@greptile review/);
    expect(text).not.toMatch(/Prompt to fix all with AI/);
    expect(text).toMatch(/gh pr checks --watch/);
    expect(text).toMatch(/wait_for_job/);
    expect(text).toMatch(/native CLI Task/);
    expect(text).toMatch(/Cap about 5 iterations/);
    expect(looksLikeDeferredDonePromise(text)).toBe(false);
  });
});

describe('formatProcessGuideDirective', () => {
  it('sends new skills to .claude/skills so native agents see them', () => {
    const text = formatProcessGuideDirective();
    expect(text).toMatch(/\.claude\/skills\/<kebab-name>\/SKILL\.md/);
    expect(text).toMatch(/Not under `\.sideboard\/skills\/`/);
    expect(text).toMatch(/Do not create a review skill/);
    expect(text).toMatch(/attach/);
    expect(text).toMatch(/AGENTS\.md/);
    expect(text).toMatch(/\.context\/review\.md/);
    expect(text).toMatch(/\.sideboard\/review\.md/);
    // Skill-specific lines only when the worktree has those skills.
    expect(text).not.toMatch(/graph-engineering/);
    expect(text).not.toMatch(/worktree-install/);
    expect(text).not.toMatch(/skill-improver/);
    expect(text).not.toMatch(/\.claude\/skills\/review\/SKILL\.md/);
  });

  it('mentions graph-engineering, worktree-install, and the review skill only when the worktree has them', () => {
    const root = mkdtempSync(join(tmpdir(), 'sb-guide-'));
    mkdirSync(join(root, '.claude/skills/graph-engineering'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/graph-engineering/SKILL.md'), '# g');
    mkdirSync(join(root, '.claude/skills/review'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/review/SKILL.md'), '# r');
    mkdirSync(join(root, '.claude/skills/worktree-install'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/worktree-install/SKILL.md'), '# i');
    const text = formatProcessGuideDirective({ worktreePath: root });
    expect(text).toMatch(/\/graph-engineering/);
    expect(text).toMatch(/\/worktree-install/);
    expect(text).toMatch(/\.claude\/skills\/review\/SKILL\.md/);
    expect(text).not.toMatch(/skill-improver/);
    expect(text).not.toMatch(/\.context\/review\.md/);
  });

  it('routes a recurring miss through skill-improver with one bar, not two', () => {
    const root = mkdtempSync(join(tmpdir(), 'sb-guide-improver-'));
    mkdirSync(join(root, '.claude/skills/review'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/review/SKILL.md'), '# r');
    const before = formatProcessGuideDirective({ worktreePath: root });
    mkdirSync(join(root, '.claude/skills/skill-improver'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/skill-improver/SKILL.md'), '# s');
    const text = formatProcessGuideDirective({ worktreePath: root });
    expect(text).toMatch(/\/skill-improver/);
    expect(text).toMatch(/you made it twice, or a person told you the rule/);
    expect(text).toMatch(/in this change/);
    expect(text).toMatch(/Skip a guide for a one-off/);
    expect(text).toMatch(/edit it; do not create another review skill/);
    // The improver line replaces the "twice" rule. Two bars side by side
    // (once vs twice) is what this guards against.
    expect(text).not.toMatch(/Same miss twice → edit the skill/);
    expect(text.split('\n')).toHaveLength(before.split('\n').length);
    // Budget guard: this rides in the cached fresh-session prefix.
    expect(text.length - before.length).toBeLessThan(200);

    const withoutReview = mkdtempSync(join(tmpdir(), 'sb-guide-improver-only-'));
    mkdirSync(join(withoutReview, '.claude/skills/skill-improver'), { recursive: true });
    writeFileSync(join(withoutReview, '.claude/skills/skill-improver/SKILL.md'), '# s');
    const scratch = formatProcessGuideDirective({ worktreePath: withoutReview });
    expect(scratch).toMatch(/\/skill-improver/);
    expect(scratch).toMatch(/Merge-readiness notes go in `\.context\/review\.md`/);
  });

  it('puts announce-on-x on the merge step only when the worktree has that skill', () => {
    const root = mkdtempSync(join(tmpdir(), 'sb-guide-announce-'));
    const thread = {
      worktreePath: root,
      repoPath: join(root, 'repo'),
      branchName: 'matt/announce',
    };
    expect(formatWorktreeDirective(thread)).not.toMatch(/announce-on-x/);
    expect(formatProcessGuideDirective({ worktreePath: root })).not.toMatch(/announce-on-x/);
    mkdirSync(join(root, '.claude/skills/announce-on-x'), { recursive: true });
    writeFileSync(join(root, '.claude/skills/announce-on-x/SKILL.md'), '# a');
    const text = formatWorktreeDirective(thread);
    expect(text).toMatch(/\/announce-on-x/);
    expect(text).toMatch(/before the turn ends/);
    expect(text).toMatch(/each pull request that merge landed/);
    expect(text).toMatch(/Do not schedule a catch-up/);
    expect(text).not.toMatch(/Post once/);
    expect(formatProcessGuideDirective({ worktreePath: root })).not.toMatch(/announce-on-x/);
  });
});

describe('mentionsPrGoal', () => {
  it('detects PR goals that need the watch-fix-push playbook', () => {
    expect(mentionsPrGoal('Commit, push, and get Greptile 5/5')).toBe(true);
    expect(mentionsPrGoal('keep going until CI is green')).toBe(true);
    expect(mentionsPrGoal('Fix CI: lint.')).toBe(true);
    expect(mentionsPrGoal('loop until checks pass')).toBe(true);
    expect(mentionsPrGoal('Commit and push.')).toBe(false);
    expect(mentionsPrGoal('rename the button')).toBe(false);
  });
});

describe('issueTicketFromThread', () => {
  it('maps GitHub and keyed ticket refs', () => {
    expect(issueTicketFromThread({ sourceType: 'ticket', sourceRef: '#12' })).toEqual({
      id: '#12',
      provider: 'github',
    });
    expect(
      issueTicketFromThread({ sourceType: 'ticket', sourceRef: 'ENG-9' }, 'linear'),
    ).toEqual({ id: 'ENG-9', provider: 'linear' });
    expect(
      issueTicketFromThread({ sourceType: 'ticket', sourceRef: 'CRM-232' }, 'abletime'),
    ).toEqual({ id: 'CRM-232', provider: 'abletime' });
    expect(issueTicketFromThread({ sourceType: 'branch', sourceRef: 'ENG-9' })).toBeNull();
  });
});

describe('formatIssueToolsDirective', () => {
  it('covers Linear, GitHub, and AbleTime Account tools', () => {
    const text = formatIssueToolsDirective({
      linear: true,
      abletime: true,
      ticketId: 'ENG-9',
      ticketProvider: 'linear',
    });
    expect(text).toMatch(/linear_search_issues/);
    expect(text).toMatch(/github_search_issues/);
    expect(text).toMatch(/updatedSince/);
    expect(text).toMatch(/linear_get_issue/);
    expect(text).toMatch(/linear_download_attachment/);
    expect(text).toMatch(/github_download_attachment/);
    expect(text).toMatch(/abletime_download_attachment/);
    expect(text).toMatch(/github_comment/);
    expect(text).toMatch(/abletime_update_task/);
    expect(text).toMatch(/abletime_orientation/);
    expect(text).toMatch(/do not invent them/);
    expect(text).toMatch(/mcp\/plugins/);
    expect(text).toMatch(/vendor issue MCP/);
    expect(text).toMatch(/mcp_github_github/);
    expect(text).toMatch(/when the Sideboard connection is working/);
    expect(text).toMatch(/ENG-9/);
    expect(text).toMatch(/Do not ask the user to `claude mcp login`/);
    expect(text).toMatch(/Do not call ask_user/);
    expect(text).toMatch(/type next steps/);
    expect(text).not.toMatch(/ask_user \(Post this review/);
    expect(text).toMatch(/reviewing a PR or ticket/);
    expect(text).toMatch(/work through the feedback/);
  });
});

describe('formatIssueToolsReminder', () => {
  it('names connected Sideboard issue tools', () => {
    const text = formatIssueToolsReminder({
      linear: true,
      abletime: false,
      ticketId: '#4',
      ticketProvider: 'github',
    });
    expect(text).toMatch(/linear_\*/);
    expect(text).toMatch(/github_\*/);
    expect(text).not.toMatch(/abletime_\*/);
    expect(text).toMatch(/#4/);
    expect(text).toMatch(/do not ask_user after it/);
    expect(text).toMatch(/Claude connector/);
    expect(text).toMatch(/when Sideboard covers it/);
    expect(text).toMatch(/type next steps/);
  });
});

describe('formatConnectedOrchestratorReminder', () => {
  it('names the orchestration chat this agent is connected to', () => {
    const text = formatConnectedOrchestratorReminder({
      id: 'orch-1',
      title: 'Fleet',
      status: 'idle',
      agent: 'claude',
    });
    expect(text).toContain('Connected orchestrator: "Fleet"');
    expect(text).toContain('sideboard://chat/orch-1');
    expect(text).toContain('notify_orchestrator');
    expect(text).not.toMatch(/archived/);
  });

  it('says when that orchestrator is archived', () => {
    const text = formatConnectedOrchestratorReminder({
      id: 'orch-1',
      title: 'Fleet',
      status: 'archived',
      agent: 'cursor',
    });
    expect(text).toMatch(/archived/);
  });

  it('is empty when there is no orchestrator', () => {
    expect(formatConnectedOrchestratorReminder(null)).toBeNull();
  });
});

describe('formatClaudeSubagentReminder', () => {
  it('tells the parent to partition writers and continue', () => {
    const text = formatClaudeSubagentReminder();
    // Goal, then the one-writer boundary and how other writers are isolated.
    expect(text).toMatch(/goal/i);
    expect(text).toMatch(/one writer/i);
    expect(text).toMatch(/short plan/i);
    expect(text).toMatch(/isolation "worktree"/);
    expect(text).toMatch(/disjoint file list/);
    expect(text).toMatch(/merge each returned branch/i);
    expect(text).toMatch(/stay in this cwd/i);
    // The block note is another worker in this chat: no isolation question, no bgIsolation=none, no mention.
    expect(text).toMatch(/another worker in this chat/);
    expect(text).toMatch(/whether to isolate/);
    expect(text).not.toMatch(/call ask_user/);
    expect(text).toMatch(/bgIsolation to none/);
    expect(text).toMatch(/not mention the note/i);
    expect(text).not.toMatch(/mandatory|\b[A-Z]{3,}\b/);
  });
});

describe('claudeSubagentTurnReminder', () => {
  const worktree = {
    agent: 'claude' as const,
    planMode: false,
    sourceType: 'branch' as const,
    repoPath: '/tmp/repo',
  };

  it('is set for a Claude worktree turn', () => {
    expect(claudeSubagentTurnReminder(worktree)).toMatch(/whether to isolate/);
  });

  it('is omitted in Plan mode and for orchestrators', () => {
    expect(claudeSubagentTurnReminder({ ...worktree, planMode: true })).toBeNull();
    expect(
      claudeSubagentTurnReminder({ ...worktree, sourceType: 'orchestration' }),
    ).toBeNull();
  });

  it('is omitted for agents that share this checkout', () => {
    for (const agent of ['cursor', 'codex', 'opencode', 'brightsy'] as const) {
      expect(claudeSubagentTurnReminder({ ...worktree, agent })).toBeNull();
    }
  });
});

describe('formatWorktreeReminder', () => {
  it('is a short line for resumed turns that points back at the directive', () => {
    const text = formatWorktreeReminder();
    expect(text.length).toBeLessThan(350);
    expect(text).toMatch(/directive/i);
    // The two misses hardest to undo survive a resume or compaction.
    expect(text).toMatch(/only in this cwd/i);
    expect(text).toMatch(/merge only when the person asks/i);
    // Automations are named nowhere else.
    expect(text).toMatch(/create_schedule/);
    expect(text).toMatch(/chatId=self/);
    expect(text).not.toMatch(/mandatory/i);
  });

  it('does not restate the directive', () => {
    const text = formatWorktreeReminder();
    const directive = formatWorktreeDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/paris',
      repoPath: '/Users/me/Projects/app',
      branchName: 'thread/paris',
    });
    // Rules the directive owns (and the goal playbook, which travels with a goal request).
    for (const owned of [/upstream/i, /main repo|main checkout/i, /watch-fix-push|If a goal is given/i, /set_workspace_tags/]) {
      expect(directive).toMatch(owned);
      expect(text).not.toMatch(owned);
    }
  });
});

describe('formatWorktreeDirective', () => {
  it('requires agents to stay in the worktree and avoid the main repo', () => {
    const text = formatWorktreeDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/paris',
      repoPath: '/Users/me/Projects/app',
      branchName: 'thread/paris',
      title: 'Paris FC',
    });
    expect(text).toContain('/tmp/sideboard/workspaces/app/paris');
    expect(text).toContain('/Users/me/Projects/app');
    expect(text).toMatch(/nickname/i);
    expect(text).toMatch(/never the worktree nickname/i);
    expect(text).toMatch(/gh pr create --draft --assignee @me -R/i);
    expect(text).toMatch(/run_dev_script/);
    expect(text).toMatch(/set_workspace_tags/);
    expect(text).toMatch(/set_dependency/);
    expect(text).toMatch(/list_order/);
    expect(text).toMatch(/show_plan/);
    // Automations ride the every-turn reminder and the schedule tool descriptions, not this prefix.
    expect(text).not.toMatch(/Automations \(sidebar/);
    expect(text).toMatch(/\/repo-listeners/);
    expect(text).toMatch(/SIDEBOARD_PORT/);
    expect(text).toMatch(/not 3000/);
    expect(text).toMatch(/preview=window/);
    expect(text).toMatch(/Electron/);
  });

  it('states the goal, what done looks like, and each boundary once, without boosters', () => {
    const count = (text: string, re: RegExp) => (text.match(new RegExp(re.source, `${re.flags}g`)) ?? []).length;
    for (const repoPath of ['/Users/me/Projects/app', '/tmp/sideboard/workspaces/app/paris']) {
      for (const originForge of [null, 'cursor', 'entire'] as const) {
        const text = formatWorktreeDirective(
          { worktreePath: '/tmp/sideboard/workspaces/app/paris', repoPath, branchName: 'thread/paris' },
          { originForge, originSlug: 'acme/notes', githubSlug: 'acme/notes' },
        );
        expect(text).toMatch(/^Goal: /m);
        expect(text).toMatch(/Done is /);
        expect(text).not.toMatch(/mandatory/i);
        expect(text).not.toMatch(/\b(NOT|NEVER|MUST|ALWAYS|DO)\b/);
        // Stay in this cwd, with why.
        expect(count(text, /Work only in this cwd/)).toBe(1);
        expect(text).toMatch(/other chats/i);
        // origin, never upstream, with why.
        expect(count(text, /never `upstream`/)).toBe(1);
        expect(text).toMatch(/template remote the person does not own/);
        // Never push the default branch or merge locally.
        expect(count(text, /main\/master/)).toBe(1);
        expect(text).toMatch(/merge locally/);
        // Merge only on a "Merge PR." turn or an explicit ask, with why.
        expect(count(text, /Merge only /)).toBe(1);
        expect(text).toMatch(/explicit ask/);
        expect(text).toMatch(/ships to everyone/);
        // A failing test's expectation changes only after a person confirms.
        expect(count(text, /expectation only after a person confirms/)).toBe(1);
        // ask_user one concrete question when stuck or guessing intent.
        expect(count(text, /`ask_user` one concrete question/)).toBe(1);
        expect(text).toMatch(/guess the intent/);
        expect(text).toMatch(/wakes an owning orchestrator/);
        expect(text).not.toMatch(/`notify_orchestrator` if an orchestrator owns you/);
      }
    }
  });

  it('updates an existing PR instead of opening another', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
        prUrl: 'https://github.com/acme/app/pull/7',
      },
      { githubSlug: 'acme/app' },
    );
    expect(text).toContain('https://github.com/acme/app/pull/7');
    expect(text).toMatch(/instead of opening a duplicate/);
    expect(text).not.toMatch(/gh pr create/);
  });

  it('names the main checkout only when it is a separate path', () => {
    const base = { worktreePath: '/tmp/sideboard/workspaces/app/paris', branchName: 'thread/paris' };
    const separate = formatWorktreeDirective({ ...base, repoPath: '/Users/me/Projects/app' });
    expect(separate).toMatch(/Main checkout: \/Users\/me\/Projects\/app/);
    expect(separate).toMatch(/leaks into all of them/);
    const same = formatWorktreeDirective({ ...base, repoPath: base.worktreePath });
    expect(same).not.toMatch(/Main checkout:/);
  });

  it('names the live Dev URL when a run script is already up', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { activeRuns: [{ scriptName: 'web', port: 4173 }] },
    );
    expect(text).toContain('http://localhost:4173');
    expect(text).toMatch(/web/);
    expect(text).toMatch(/Open that URL/);
    expect(text).not.toMatch(/allocated `SIDEBOARD_PORT`/);
    expect(text).not.toMatch(/Electron window/);
  });

  it('tells agents the Electron window is the app when preview=window', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { activeRuns: [{ scriptName: 'dev', port: 5173, preview: 'window' }] },
    );
    expect(text).toContain('http://localhost:5173');
    expect(text).toMatch(/Electron window/);
    expect(text).toMatch(/do not open it in a browser/i);
    expect(text).not.toMatch(/Open that URL \(browser/);
  });

  it('pins draft PR create to the origin slug when provided', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { githubSlug: 'mattlevine/storycycle-ai' },
    );
    expect(text).toContain('gh pr create --draft --assignee @me -R mattlevine/storycycle-ai');
    expect(text).toMatch(/unless the user named someone else/i);
    expect(text).toMatch(/body-file/);
    expect(text).toMatch(/may target upstream/i);
    expect(text).toMatch(/git push -u origin HEAD/i);
    expect(text).toMatch(/Keychain/);
    expect(text).toMatch(/already authenticate/);
    expect(text).toMatch(/Do not set GitHub token environment variables/);
    expect(text).not.toMatch(/GH_TOKEN/);
    expect(text).toMatch(/never `upstream`/);
    expect(text).toMatch(/Commit and push\./);
    expect(text).toMatch(/Ready for review\./);
    expect(text).toMatch(/Merge PR\./);
    expect(text).toMatch(/Merge only on a "Merge PR\." turn/);
    expect(text).toMatch(/gh pr merge/);
    expect(text).toMatch(/gh stack merge/);
    // Goal playbook and git-phrase expansions travel with the request, not here.
    expect(text).not.toMatch(/gh pr checks --watch/);
    expect(text).not.toMatch(/Short git requests/i);
    expect(text).toMatch(/Git authentication \(Settings → Git mode: auto\)/);
    expect(text).not.toMatch(/GitHub app/i);
    expect(text).toMatch(/\.claude\/skills\/<kebab-name>\/SKILL\.md/);
    expect(text).toMatch(/Not under `\.sideboard\/skills\/`/);
    expect(text).toMatch(/Skip a guide for a one-off/);
    // Budget guard: the fresh-session worktree playbook stays under ~1.1k tokens.
    expect(text.length).toBeLessThan(4_600);
  });

  it('injects gh-mode instructions instead of the SSH fallback', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { githubSlug: 'acme/app', gitAuthMode: 'gh' },
    );
    expect(text).toMatch(/mode: gh CLI/);
    expect(text).toMatch(/already authenticate/);
    expect(text).toMatch(/Do not set GitHub token environment variables/);
    expect(text).not.toMatch(/GH_TOKEN/);
    expect(text).not.toMatch(/Permission denied \(publickey\)/);
    expect(text).not.toMatch(/GitHub app/i);
  });

  it('tells a Cursor checkout to use origin instead of gh', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { originForge: 'cursor', originSlug: 'acme/notes' },
    );
    expect(text).toContain('origin pr create --draft --push -R acme/notes');
    expect(text).toMatch(/Settings → Git → Cursor/);
    expect(text).toMatch(/origin pr merge/);
    expect(text).toMatch(/origin auth setup-git/);
    expect(text).toMatch(/no issue tracker/);
    expect(text).not.toMatch(/gh pr create/);
    expect(text).not.toMatch(/Git authentication \(Settings → Git mode/);
    expect(text.length).toBeLessThan(4_600);
  });

  it('tells an Entire checkout to open a trail instead of a GitHub PR', () => {
    const text = formatWorktreeDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        repoPath: '/Users/me/Projects/app',
        branchName: 'thread/paris',
      },
      { originForge: 'entire', originSlug: 'acme/notes' },
    );
    expect(text).toContain('entire trail create --title');
    expect(text).toMatch(/Settings → Git → Entire/);
    expect(text).toMatch(/entire trail merge/);
    expect(text).toMatch(/Trails replace pull requests/);
    expect(text).not.toMatch(/gh pr create/);
    expect(text).not.toMatch(/origin pr create/);
    expect(text).not.toMatch(/Git authentication \(Settings → Git mode/);
    expect(text.length).toBeLessThan(4_500);
  });
});

describe('formatRenameBranchDirective', () => {
  it('asks the agent to rename placeholder branches', () => {
    const text = formatRenameBranchDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/paris',
      branchName: 'paris',
    });
    expect(text).toMatch(/git branch -m/i);
    expect(text).toContain('paris');
  });

  it('still treats leftover thread/ branches as placeholders', () => {
    const text = formatRenameBranchDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/paris',
      branchName: 'thread/paris',
    });
    expect(text).toContain('thread/paris');
  });

  it('skips renamed task branches', () => {
    expect(
      formatRenameBranchDirective({
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        branchName: 'fix/panel-width',
      }),
    ).toBeNull();
  });

  it('still treats collision-suffixed placeholder branches as temporary', () => {
    const text = formatRenameBranchDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/ajax',
      branchName: 'ajax-2',
    });
    expect(text).toMatch(/git branch -m/i);
    expect(text).toContain('ajax-2');
  });

  it('keeps the ticket id in the suggested rename for issue worktrees', () => {
    const text = formatRenameBranchDirective({
      worktreePath: '/tmp/sideboard/workspaces/app/eng-12-paris',
      branchName: 'eng-12-paris',
      sourceType: 'ticket',
      sourceRef: 'ENG-12',
    });
    expect(text).toContain('eng-12-eng-fix-thing');
    expect(text).toMatch(/Keep ticket `eng-12`/);
  });

  it('prefixes examples when an account branch prefix is set', () => {
    const text = formatRenameBranchDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        branchName: 'thread/paris',
        sourceType: 'ticket',
        sourceRef: 'BB-1234',
      },
      { branchPrefix: 'matt' },
    );
    expect(text).toContain('matt/bb-1234-eng-fix-thing');
    expect(text).toContain('matt/<ticket-or-task>-<short-kebab-description>');
  });

  it('includes custom rename_branch prompt when provided', () => {
    const text = formatRenameBranchDirective(
      {
        worktreePath: '/tmp/sideboard/workspaces/app/paris',
        branchName: 'thread/paris',
      },
      { customPrompt: 'Use a short kebab-case branch name.' },
    );
    expect(text).toContain('Use a short kebab-case branch name.');
  });
});
