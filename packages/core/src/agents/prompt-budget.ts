/**
 * Word budget for the prompt text Sideboard injects into agents.
 *
 * Every surface below is rendered with fixed, realistic inputs and counted in
 * whitespace-separated words. `prompt-budget.test.ts` fails when a surface
 * grows past its budget, so a prompt change shows its cost as a number.
 * `pnpm --filter @sideboard-ai/core prompt-budget` prints the table.
 *
 * Raise a budget only in the same PR that grows the prompt, with a reason in
 * that PR. Cutting a prompt should lower its budget in the same PR.
 *
 * Test-only: it imports `typescript` (a devDependency). Do not export it from
 * `src/index.ts`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  PILOT_TOOL_DESCRIPTIONS,
  PILOT_TOOL_SCHEMAS,
  WAIT_FOR_TURN_DESCRIPTION,
  WAIT_FOR_TURN_SCHEMA,
} from '../agent-rpc/pilot-tools.js';
import { formatGitAuthModeDirective } from '../git/git-auth-mode.js';
import {
  coordinatorSystemPrompt,
  coordinatorTurnReminder,
  ensureGlobalCoordinatorCwd,
} from '../orchestrator/coordinator-prompt.js';
import { formatLeadTurnBlock, LEAD_MEMORY_MAX_CHARS } from '../store/lead-agent.js';
import {
  formatOptionalServicesDirective,
  formatOptionalServicesReminder,
} from '../integrations/optional-services.js';
import { formatViewerContextDirective, formatViewerContextReminder } from '../store/account-profile.js';
import { formatEnvDirective, formatEnvReminder } from '../store/env-vars.js';
import { formatCursorGitDirective, formatEntireGitDirective } from './forge-git-directives.js';
import { PLAN_MODE_OFF_INSTRUCTION } from './types.js';
import { completionCheckPrompt, sendBackPrompt } from '../review/completion-check.js';
import {
  formatArtifactDirective,
  formatClaudeSubagentReminder,
  formatIssueToolsDirective,
  formatIssueToolsReminder,
  formatLongRunningDirective,
  formatLongRunningReminder,
  formatPrGateDirective,
  formatProcessGuideDirective,
  formatUiReminder,
  formatWorktreeDirective,
  formatWorktreeReminder,
} from './instructions.js';
import { formatTurnMeter } from './turn-meter.js';

/**
 * Surface → max words: the last count plus ~3% headroom. Started 2026-12-11;
 * lowered 2026-12-12 after cutting rules stated in more than one surface, and
 * 2026-12-14 after cutting procedure, steering, and UI trivia from the prompts
 * and tool descriptions (Unhobble the harness). lead.turn-block is mostly the
 * person's memory at its cap. coordinator.agents-md raised 2026-12-16 for the
 * "Setting things up" lines (guided setup, person-confirmed settings cards).
 * tool-descriptions raised 2026-12-17 for wait_for_turn's `events` (a wait
 * returns early with news from the caller's other chats), net of a cut to
 * notify_orchestrator's reason text. ui.artifact-directive and tool-descriptions
 * raised 2026-12-18 so documents follow the app's light/dark theme: the authoring
 * line (theme variables, body background, currentColor) and present_artifact's
 * theme contract. Lowered 2026-12-19 (Now 5 slice 3) after rewriting the tool
 * descriptions and the coordinator AGENTS.md as what each does, or goal, why,
 * and done; the total is now under half the 2026-12-14 baseline of 14,163.
 * completion-check.* added 2026-12-21 (Now 4): the one-shot checker's
 * instructions and the turn that sends its misses back to the worker.
 * turn-meter.line added 2026-12-23 (Next 8, budget slice): every turn's time
 * and spend, and what is left under a plan's caps. completion-check.prompt raised
 * 2026-12-24: the checker judges only the Done-when items, names each miss's item,
 * and reports what the diff and captures cannot show as unchecked.
 * coordinator.agents-md raised 2026-12-27: a top-level orchestrator is a manager
 * that hands workstreams to sub-orchestrators and single changes to workspaces,
 * and ends its turn after dispatching (a worker's turn end wakes it) instead of
 * looping wait_for_turn; the loop stays for a Slack or cloud reply.
 */
export const PROMPT_WORD_BUDGETS = {
  'coordinator.agents-md': 820,
  'coordinator.system-prompt': 39,
  'coordinator.turn-reminder': 38,
  'lead.turn-block': 489,
  'worktree.directive': 607,
  'worktree.reminder': 29,
  'claude-subagent.reminder': 84,
  'ui.artifact-directive': 90,
  'ui.reminder': 30,
  'issue-tools.directive': 132,
  'issue-tools.reminder': 29,
  'pr-gate.directive': 91,
  'process-guide.directive': 99,
  'long-running.directive': 79,
  'long-running.reminder': 27,
  'forge-git.github': 105,
  'forge-git.cursor': 126,
  'forge-git.entire': 109,
  'connectors.directive': 109,
  'connectors.reminder': 37,
  'viewer-context.directive': 59,
  'viewer-context.reminder': 12,
  'env.directive': 42,
  'env.reminder': 15,
  'plan-mode-off.reminder': 29,
  'tool-descriptions': 4098,
  'completion-check.prompt': 122,
  'completion-check.send-back': 34,
  'turn-meter.line': 36,
} as const satisfies Record<string, number>;

export type PromptSurfaceId = keyof typeof PROMPT_WORD_BUDGETS;

export type PromptBudgetRow = {
  surface: PromptSurfaceId;
  words: number;
  budget: number;
};

/** Whitespace-separated words — the unit every budget uses. */
export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_SRC = resolve(HERE, '..');
/** This git checkout. The worktree directive checks it for `.claude/skills/*`. */
const REPO_ROOT = resolve(CORE_SRC, '..', '..', '..');

/** Packaged helper path, as a Sideboard.app user sees it (not resolved on this machine). */
const PACKAGED_DETACHED_JOB =
  '/Applications/Sideboard.app/Contents/Resources/sideboard-mcp/scripts/detached-job.cjs';
const ORCH_ID = '00000000-0000-4000-8000-000000000001';

/**
 * Render every surface. Call with `SIDEBOARD_APP_DATA` and `HOME` pointed at an
 * empty dir (the test does), so the count does not depend on this machine's
 * settings and nothing is written to the real store.
 *
 * One representative variant each:
 * - coordinator.agents-md: the AGENTS.md `ensureGlobalCoordinatorCwd` writes for
 *   a desktop orchestration chat, default settings, no projects.
 * - coordinator.system-prompt: desktop audience, one GitHub workspace.
 * - coordinator.turn-reminder: top-level orchestrator, goal set, no peer notes.
 * - lead.turn-block: the lead agent's extra lines on that reminder in full
 *   (fresh session or changed), with a one-line role and a memory filled to
 *   its cap. Unchanged turns get two lines instead.
 * - worktree.directive: GitHub origin (`acme/app`), git auth `auto`, no PR yet,
 *   no Dev app running, computer use off, and this repo's `.claude/skills`
 *   present (so every skill-gated line counts). Includes process-guide.directive.
 * - issue-tools.*: GitHub, Linear, and AbleTime all connected, no ticket.
 * - long-running.*: the packaged detached-job helper path, no Dev app running.
 * - forge-git.github: `formatGitAuthModeDirective('auto')`, the GitHub-origin block
 *   inside worktree.directive. cursor / entire: the other origins, slug set.
 * - connectors.*: Vercel and Supabase connected, both CLIs installed.
 * - viewer-context.*: a one-line account context, no project context.
 * - env.*: project `app`. plan-mode-off.reminder: every turn with Plan off.
 * - tool-descriptions: see {@link renderToolDescriptions}.
 * - completion-check.prompt: the checker's instructions and section labels, a
 *   one-line Done-when and brief, no captures, empty diff (inputs are the PR's).
 *   completion-check.send-back: one miss.
 * - turn-meter.line: the longest form, a step chat with no USD recorded (its own
 *   or the plan's) under both a USD and a token limit. It rides on every turn.
 */
export function renderPromptSurfaces(): Record<PromptSurfaceId, string> {
  const agentsMd = readFileSync(
    join(ensureGlobalCoordinatorCwd(), 'AGENTS.md'),
    'utf8',
  );
  const issueOpts = { linear: true, abletime: true, github: true } as const;
  return {
    'coordinator.agents-md': agentsMd,
    'coordinator.system-prompt': coordinatorSystemPrompt({
      goal: 'Orchestration',
      parentId: ORCH_ID,
      audience: 'desktop',
      workspaces: [
        {
          name: 'app',
          path: '/Users/dev/Projects/app',
          addedAt: '2026-12-11T00:00:00.000Z',
          githubSlug: 'acme/app',
        },
      ],
    }),
    'coordinator.turn-reminder': coordinatorTurnReminder({
      parentId: ORCH_ID,
      goal: 'Orchestration',
    }),
    'lead.turn-block': formatLeadTurnBlock(LEAD_ROLE_SAMPLE, leadMemoryAtCap()),
    'worktree.directive': formatWorktreeDirective(
      {
        worktreePath: REPO_ROOT,
        repoPath: '/Users/dev/Projects/app',
        branchName: 'dev/fix-login-redirect',
      },
      { githubSlug: 'acme/app', originForge: 'github', originSlug: 'acme/app', gitAuthMode: 'auto' },
    ),
    'worktree.reminder': formatWorktreeReminder(),
    'claude-subagent.reminder': formatClaudeSubagentReminder(),
    'ui.artifact-directive': formatArtifactDirective(),
    'ui.reminder': formatUiReminder(),
    'issue-tools.directive': formatIssueToolsDirective(issueOpts) ?? '',
    'issue-tools.reminder': formatIssueToolsReminder(issueOpts) ?? '',
    'pr-gate.directive': formatPrGateDirective(),
    'process-guide.directive': formatProcessGuideDirective({ worktreePath: REPO_ROOT }),
    'long-running.directive': formatLongRunningDirective({ scriptPath: PACKAGED_DETACHED_JOB }),
    'long-running.reminder': formatLongRunningReminder({ scriptPath: PACKAGED_DETACHED_JOB }),
    'forge-git.github': formatGitAuthModeDirective('auto'),
    'forge-git.cursor': formatCursorGitDirective('acme/app'),
    'forge-git.entire': formatEntireGitDirective('acme/app'),
    'connectors.directive': formatOptionalServicesDirective(CONNECTORS, CONNECTOR_CLIS) ?? '',
    'connectors.reminder': formatOptionalServicesReminder(CONNECTORS, CONNECTOR_CLIS) ?? '',
    'viewer-context.directive': formatViewerContextDirective({
      notes: VIEWER_NOTES,
      accountNotes: VIEWER_NOTES,
      projectNotes: '',
    }),
    'viewer-context.reminder': formatViewerContextReminder(),
    'env.directive': formatEnvDirective('app'),
    'env.reminder': formatEnvReminder('app'),
    'plan-mode-off.reminder': PLAN_MODE_OFF_INSTRUCTION,
    'tool-descriptions': renderToolDescriptions().text,
    'completion-check.prompt': completionCheckPrompt({
      brief: 'Fix the login redirect.',
      criteria: { source: 'done-when', text: 'Login returns to the page it came from.' },
      diff: '',
      captures: [],
    }),
    'completion-check.send-back': sendBackPrompt(['No test covers the redirect.'], 1),
    'turn-meter.line': formatTurnMeter({
      elapsedMs: 8_040_000,
      usage: { inputTokens: 1_000, outputTokens: 500 },
      cap: {
        spendLimitUsd: 5,
        tokenBudget: 2_000_000,
        usage: { inputTokens: 1_000, outputTokens: 500 },
        own: false,
      },
    }),
  };
}

/** Vercel and Supabase connected, both CLIs installed. */
const CONNECTORS = { vercelToken: 'v', supabaseAccessToken: 's' };
const CONNECTOR_CLIS = { vercel: true, supabase: true } as const;
const VIEWER_NOTES = 'The marketing site is https://www.example.com. The support email is support@example.com.';

const LEAD_ROLE_SAMPLE =
  'Engineering lead for my repos. Sort what comes in, hand it to workspaces, and tell me what needs me.';

/** Realistic memory lines repeated up to the cap: what a full memory costs per lead turn. */
function leadMemoryAtCap(): string {
  const lines = [
    '- Prefers one draft PR per slice; never merges without being asked.',
    '- The phone app and relay are owned by the mobile workspace; leave them alone.',
    '- Ships on Fridays after CI is green on main.',
  ];
  let out = '';
  for (let i = 0; ; i += 1) {
    const next = out ? `${out}\n${lines[i % lines.length]}` : lines[0]!;
    if (next.length > LEAD_MEMORY_MAX_CHARS) return out;
    out = next;
  }
}

export function measurePromptBudget(): PromptBudgetRow[] {
  const surfaces = renderPromptSurfaces();
  return (Object.keys(PROMPT_WORD_BUDGETS) as PromptSurfaceId[]).map((surface) => ({
    surface,
    words: countWords(surfaces[surface]),
    budget: PROMPT_WORD_BUDGETS[surface],
  }));
}

export function formatPromptBudgetTable(rows: readonly PromptBudgetRow[]): string {
  const width = Math.max('surface'.length, ...rows.map((r) => r.surface.length));
  const line = (a: string, b: string, c: string, d: string) =>
    `${a.padEnd(width)}  ${b.padStart(6)}  ${c.padStart(6)}  ${d}`;
  return [
    line('surface', 'words', 'budget', ''),
    ...rows.map((r) =>
      line(r.surface, String(r.words), String(r.budget), r.words > r.budget ? 'OVER' : ''),
    ),
  ]
    .map((s) => s.trimEnd())
    .join('\n');
}

// ---------------------------------------------------------------------------
// Tool descriptions: Agent RPC pilot tools + every Sideboard MCP registration.
// ---------------------------------------------------------------------------

/** A runtime value inside a description (`${t.id}`) counts as one word. */
const RUNTIME_VALUE = 'X';

function collectSchemaDescriptions(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const v of value) collectSchemaDescriptions(v, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, v] of Object.entries(value)) {
    if (key === 'description' && typeof v === 'string') out.push(v);
    else collectSchemaDescriptions(v, out);
  }
}

/** Runtime values the last scan counted as one word (see {@link RUNTIME_VALUE}). */
let unresolved = 0;

/**
 * Pilot tools (`agent-rpc/pilot-tools.ts`: descriptions and schema
 * descriptions, including wait_for_turn) plus every `server.tool(...)`
 * registration in `src/mcp/*.ts`: its description and its parameters'
 * `.describe(...)` text. The MCP registry is read from source because
 * `startMcpServer` registers inline and cannot run in a test. Constants are
 * followed across relative imports. A profile conditional
 * (`worktree ? 'a' : 'b'`) counts both branches, since each is injected in one
 * profile. A tool registered in both profiles counts once per registration.
 */
export function renderToolDescriptions(): {
  text: string;
  mcpRegistrations: number;
  unresolved: number;
  /** Sideboard MCP tool name → its description and parameter text (every registration). */
  byTool: Record<string, string>;
} {
  unresolved = 0;
  const parts: string[] = [];
  const byTool: Record<string, string[]> = {};
  for (const name of Object.keys(PILOT_TOOL_DESCRIPTIONS) as (keyof typeof PILOT_TOOL_DESCRIPTIONS)[]) {
    parts.push(PILOT_TOOL_DESCRIPTIONS[name]);
    collectSchemaDescriptions(PILOT_TOOL_SCHEMAS[name], parts);
  }
  parts.push(WAIT_FOR_TURN_DESCRIPTION);
  collectSchemaDescriptions(WAIT_FOR_TURN_SCHEMA, parts);

  const mcpDir = join(CORE_SRC, 'mcp');
  let mcpRegistrations = 0;
  const files = readdirSync(mcpDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .sort();
  for (const file of files) {
    const sf = loadSource(join(mcpDir, file));
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'tool' &&
        node.arguments.length >= 3
      ) {
        mcpRegistrations += 1;
        const own: string[] = [textOf(node.arguments[1]!, sf, 0)];
        for (const arg of node.arguments.slice(2)) {
          // A schema shared from another module (`SPECS.tool.inputSchema`) is read where it is written.
          const shared = ts.isPropertyAccessExpression(arg) ? resolveProperty(arg, sf) : null;
          collectDescribeCalls(shared?.node ?? arg, shared?.sf ?? sf, own);
        }
        parts.push(...own);
        const name = node.arguments[0]!;
        if (ts.isStringLiteral(name)) (byTool[name.text] ??= []).push(...own);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return {
    text: parts.join('\n'),
    mcpRegistrations,
    unresolved,
    byTool: Object.fromEntries(Object.entries(byTool).map(([k, v]) => [k, v.join('\n')])),
  };
}

/** `.describe('…')` text in a zod shape. Skips handler bodies. */
function collectDescribeCalls(node: ts.Node, sf: ts.SourceFile, out: string[]): void {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'describe' &&
    node.arguments[0]
  ) {
    out.push(textOf(node.arguments[0], sf, 0));
  }
  ts.forEachChild(node, (child) => collectDescribeCalls(child, sf, out));
}

const sourceCache = new Map<string, ts.SourceFile>();

function loadSource(path: string): ts.SourceFile {
  let sf = sourceCache.get(path);
  if (!sf) {
    sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    sourceCache.set(path, sf);
  }
  return sf;
}

type Resolved = { node: ts.Expression; sf: ts.SourceFile };

/**
 * Initializer for `name`: a `const` in this file (one declaration by that name),
 * else a relative named import followed into its module.
 */
function resolveIdentifier(name: string, sf: ts.SourceFile): Resolved | null {
  const decls: ts.VariableDeclaration[] = [];
  const findDecl = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      decls.push(node);
    }
    ts.forEachChild(node, findDecl);
  };
  findDecl(sf);
  if (decls.length === 1 && decls[0]!.initializer) {
    return { node: decls[0]!.initializer, sf };
  }
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    const hit =
      bindings && ts.isNamedImports(bindings)
        ? bindings.elements.find((el) => el.name.text === name)
        : undefined;
    const spec = stmt.moduleSpecifier.text;
    if (!hit || !spec.startsWith('.')) continue;
    const target = `${resolve(dirname(sf.fileName), spec).replace(/\.js$/, '')}.ts`;
    if (!existsSync(target)) return null;
    return resolveIdentifier(hit.propertyName?.text ?? name, loadSource(target));
  }
  return null;
}

/** `a.b.c`, where `a` is an object literal this or an imported module declares. */
function resolveProperty(node: ts.PropertyAccessExpression, sf: ts.SourceFile): Resolved | null {
  const base = ts.isIdentifier(node.expression)
    ? resolveIdentifier(node.expression.text, sf)
    : ts.isPropertyAccessExpression(node.expression)
      ? resolveProperty(node.expression, sf)
      : null;
  const obj = base && unwrap(base.node);
  if (!base || !obj || !ts.isObjectLiteralExpression(obj)) return null;
  const prop = obj.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === node.name.text,
  );
  return prop ? { node: prop.initializer, sf: base.sf } : null;
}

/** `{ … } as const` → the object literal. */
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isAsExpression(node) ? unwrap(node.expression) : node;
}

/** Best-effort static text of a description expression. */
function textOf(node: ts.Expression, sf: ts.SourceFile, depth: number): string {
  const n = unwrap(node);
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (depth <= 12) {
    if (ts.isTemplateExpression(n)) {
      return (
        n.head.text +
        n.templateSpans.map((s) => textOf(s.expression, sf, depth + 1) + s.literal.text).join('')
      );
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return textOf(n.left, sf, depth + 1) + textOf(n.right, sf, depth + 1);
    }
    if (ts.isConditionalExpression(n)) {
      return `${textOf(n.whenTrue, sf, depth + 1)}\n${textOf(n.whenFalse, sf, depth + 1)}`;
    }
    if (ts.isIdentifier(n)) {
      const hit = resolveIdentifier(n.text, sf);
      if (hit) return textOf(hit.node, hit.sf, depth + 1);
    }
    if (ts.isPropertyAccessExpression(n)) {
      const hit = resolveProperty(n, sf);
      if (hit) return textOf(hit.node, hit.sf, depth + 1);
    }
  }
  unresolved += 1;
  return RUNTIME_VALUE;
}
