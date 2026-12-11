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
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import { formatCursorGitDirective, formatEntireGitDirective } from './forge-git-directives.js';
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

/** Surface → max words. Started at the 2026-12-11 count plus ~5% headroom. */
export const PROMPT_WORD_BUDGETS = {
  'coordinator.agents-md': 2018,
  'coordinator.system-prompt': 76,
  'coordinator.turn-reminder': 81,
  'worktree.directive': 853,
  'worktree.reminder': 87,
  'claude-subagent.reminder': 146,
  'ui.artifact-directive': 272,
  'ui.reminder': 162,
  'issue-tools.directive': 456,
  'issue-tools.reminder': 62,
  'pr-gate.directive': 184,
  'process-guide.directive': 166,
  'long-running.directive': 297,
  'long-running.reminder': 162,
  'forge-git.github': 125,
  'forge-git.cursor': 129,
  'forge-git.entire': 111,
  'tool-descriptions': 10666,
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
 * Point Sideboard's settings and home at an empty temp dir while rendering, so
 * the count does not depend on this Mac's settings (computer use, defaults,
 * account notes) and nothing is written to the real store.
 */
function withIsolatedSideboardHome<T>(fn: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'sideboard-prompt-budget-'));
  const saved = { appData: process.env.SIDEBOARD_APP_DATA, home: process.env.HOME };
  process.env.SIDEBOARD_APP_DATA = join(dir, 'app-data');
  process.env.HOME = join(dir, 'home');
  try {
    return fn();
  } finally {
    if (saved.appData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = saved.appData;
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Render every surface. One representative variant each:
 * - coordinator.agents-md: the AGENTS.md `ensureGlobalCoordinatorCwd` writes for
 *   a desktop orchestration chat with an id, default settings, no projects.
 * - coordinator.system-prompt: desktop audience, one GitHub workspace.
 * - coordinator.turn-reminder: top-level orchestrator, goal set, no peer notes.
 * - worktree.directive: GitHub origin (`acme/app`), git auth `auto`, no PR yet,
 *   no Dev app running, computer use off, and this repo's `.claude/skills`
 *   present (so every skill-gated line counts). Includes process-guide.directive.
 * - issue-tools.*: GitHub, Linear, and AbleTime all connected, no ticket.
 * - long-running.*: the packaged detached-job helper path, no Dev app running.
 * - forge-git.github: `formatGitAuthModeDirective('auto')`, the GitHub-origin block
 *   inside worktree.directive. cursor / entire: the other origins, slug set.
 * - tool-descriptions: see {@link renderToolDescriptions}.
 */
export function renderPromptSurfaces(): Record<PromptSurfaceId, string> {
  return withIsolatedSideboardHome(() => {
    const agentsMd = readFileSync(
      join(ensureGlobalCoordinatorCwd({ orchestratorThreadId: ORCH_ID }), 'AGENTS.md'),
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
      'tool-descriptions': renderToolDescriptions().text,
    };
  });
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
export function renderToolDescriptions(): { text: string; mcpRegistrations: number } {
  const parts: string[] = [];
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
        parts.push(textOf(node.arguments[1]!, sf, 0));
        for (const arg of node.arguments.slice(2)) collectDescribeCalls(arg, sf, parts);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { text: parts.join('\n'), mcpRegistrations };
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
    sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    sourceCache.set(path, sf);
  }
  return sf;
}

function resolveImportPath(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec).replace(/\.js$/, '');
  return [`${base}.ts`, join(base, 'index.ts')].find((c) => existsSync(c)) ?? null;
}

type Resolved = { node: ts.Expression; sf: ts.SourceFile };

/**
 * Initializer for `name`: a `const` in this file (one declaration by that name),
 * else a relative named import / re-export followed into its module.
 */
function resolveIdentifier(name: string, sf: ts.SourceFile, depth: number): Resolved | null {
  if (depth > 8) return null;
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
    let elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[] = [];
    if (ts.isImportDeclaration(stmt)) {
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) elements = bindings.elements;
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        elements = stmt.exportClause.elements;
      }
    } else {
      continue;
    }
    const spec =
      stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : null;
    if (!spec) continue;
    const hit = elements.find((el) => el.name.text === name);
    if (!hit) continue;
    const target = resolveImportPath(sf.fileName, spec);
    if (!target) return null;
    return resolveIdentifier(hit.propertyName?.text ?? name, loadSource(target), depth + 1);
  }
  return null;
}

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isNonNullExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}

function resolveExpression(node: ts.Expression, sf: ts.SourceFile, depth: number): Resolved | null {
  const n = unwrap(node);
  if (ts.isIdentifier(n)) {
    const hit = resolveIdentifier(n.text, sf, depth + 1);
    return hit ? resolveExpression(hit.node, hit.sf, depth + 1) : null;
  }
  return { node: n, sf };
}

/** Best-effort static text of a description expression. */
function textOf(node: ts.Expression, sf: ts.SourceFile, depth: number): string {
  if (depth > 12) return RUNTIME_VALUE;
  const n = unwrap(node);
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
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
    const hit = resolveIdentifier(n.text, sf, depth + 1);
    return hit ? textOf(hit.node, hit.sf, depth + 1) : RUNTIME_VALUE;
  }
  if (ts.isPropertyAccessExpression(n)) {
    const obj = resolveExpression(n.expression, sf, depth + 1);
    if (obj && ts.isObjectLiteralExpression(obj.node)) {
      const prop = obj.node.properties.find(
        (p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
          p.name.text === n.name.text,
      );
      if (prop) return textOf(prop.initializer, obj.sf, depth + 1);
    }
    return RUNTIME_VALUE;
  }
  if (
    ts.isCallExpression(n) &&
    ts.isPropertyAccessExpression(n.expression) &&
    n.expression.name.text === 'join'
  ) {
    const arr = resolveExpression(n.expression.expression, sf, depth + 1);
    if (arr && ts.isArrayLiteralExpression(arr.node)) {
      const sep = n.arguments[0] ? textOf(n.arguments[0], sf, depth + 1) : ',';
      return arr.node.elements.map((el) => textOf(el, arr.sf, depth + 1)).join(sep);
    }
  }
  return RUNTIME_VALUE;
}
