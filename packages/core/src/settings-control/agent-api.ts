/**
 * The three agent methods behind the orchestration MCP tools
 * (`mcp/settings-tools.ts`). Agent RPC does not expose them yet: an RPC call
 * carries no verified orchestrator identity, and `set_setting` must know which
 * chat's card it raises (docs/system/agent-rpc.md, follow-up).
 */
import { stampAskUserBlock } from '../orchestrator/agent-block.js';
import { checkSetupGuide, findSetupGuide, SETUP_GUIDES, type CheckedGuide, type GuideContext } from './guides.js';
import { isSettingSection, readSettingsView, type SettingsReadView } from './index.js';
import { SETTING_SECTIONS, settingsPaneLink } from './registry.js';
import { createSettingsRequest } from './requests.js';

export const GET_SETTINGS_DESCRIPTION =
  "Allowlisted settings, one line each: value · options · label: what it does · pane. Credentials as set / not set only. This chat's pending card and recent outcomes.";

export const SET_SETTING_DESCRIPTION =
  'Ask the person to change up to 6 allowlisted settings on a confirmation card (old → new, what it does, any risk). Only their answer on the card applies it. Stop and wait, then get_settings to confirm. Never for keys or tokens: link the pane.';

export const GET_SETUP_GUIDE_DESCRIPTION =
  'Setup guides. No id lists them; an id checks every step and returns status, what to do, and next. Recheck after each step.';

/**
 * What get_settings returns: compact, so the whole of it stays under the MCP
 * result clip (TOOL_RESULT_STORE_MAX_CHARS). One line per setting, keyed by its
 * id: value · options · label: what it does · pane (· read-only).
 */
export type CompactSettingsView = {
  settings: Record<string, string>;
  credentials: Record<string, string>;
  open: string;
  pending: SettingsReadView['pending'];
  recent: string[];
};

const RECENT_MAX = 3;
const RECENT_LINE_MAX = 240;

export function compactSettingsView(view: SettingsReadView): CompactSettingsView {
  const settings: Record<string, string> = {};
  for (const row of view.settings) {
    const options = row.values ? row.values.join('|') : row.range ?? (row.kind === 'boolean' ? 'true|false' : 'text');
    const pane = row.link.replace('sideboard://settings/', '');
    settings[row.key] = `${String(row.value)} · ${options} · ${row.label}: ${row.short} · ${pane}${row.writable ? '' : ' · read-only'}`;
  }
  const credentials: Record<string, string> = {};
  for (const c of view.credentials) credentials[c.label] = `${c.status} · ${c.pane}`;
  return {
    settings,
    credentials,
    open: 'sideboard://settings/<pane>, the last field of each line. Values for set_setting are the first field.',
    pending: view.pending ? { ...view.pending, question: view.pending.question.slice(0, 300) } : null,
    recent: view.recent.slice(-RECENT_MAX).map((r) => {
      const line = `${r.at} ${r.outcome}: ${r.changes.join('; ')}${r.note ? ` (${r.note})` : ''}`;
      return line.length > RECENT_LINE_MAX ? `${line.slice(0, RECENT_LINE_MAX - 1)}…` : line;
    }),
  };
}

export function getSettingsForAgent(params: { section?: unknown }, chatId?: string): CompactSettingsView | { error: string } {
  if (params.section != null && params.section !== '' && !isSettingSection(params.section)) {
    return { error: `section is one of: ${SETTING_SECTIONS.join(', ')}` };
  }
  return compactSettingsView(
    readSettingsView({
      ...(isSettingSection(params.section) ? { section: params.section } : {}),
      ...(chatId ? { chatId } : {}),
    }),
  );
}

export type RequestSettingResult =
  | {
      ok: true;
      requestId: string;
      /** The card, in ask_user's shape: the composer, Needs you, and the phone read it from this result. */
      questions: [{ question: string; header?: string; forPerson: true; options: Array<{ label: string; description?: string }> }];
      changes: Array<{ key: string; from: unknown; to: unknown; requested: boolean; risk: string | null; link: string }>;
      message: string;
    }
  | { ok: false; error: string };

export function requestSettingChangeForAgent(
  params: { changes?: unknown; key?: unknown; value?: unknown; why?: unknown },
  caller: { chatId: string | undefined; title: string | undefined },
  deps: { stamp?: (chatId: string, questions: Array<{ question: string }>) => void } = {},
): RequestSettingResult {
  const chatId = caller.chatId?.trim();
  if (!chatId) return { ok: false, error: 'Only a Sideboard orchestrator chat can ask the person to change settings.' };
  const list = Array.isArray(params.changes)
    ? (params.changes as Array<{ key?: unknown; value?: unknown }>)
    : params.key != null
      ? [{ key: params.key, value: params.value }]
      : [];
  const changes = list.map((c) => ({ key: String(c?.key ?? ''), value: c?.value }));
  const created = createSettingsRequest({
    chatId,
    chatTitle: caller.title?.trim() || 'Lead',
    changes,
    ...(typeof params.why === 'string' ? { why: params.why } : {}),
  });
  if (!created.ok) return created;
  const { request } = created;
  const question = { ...request.question, forPerson: true as const };
  (deps.stamp ?? ((id, qs) => void stampAskUserBlock(() => ({ id }), qs)))(chatId, [question]);
  return {
    ok: true,
    requestId: request.id,
    questions: [question],
    changes: request.changes.map((c) => ({ key: c.key, from: c.from, to: c.to, requested: c.requested, risk: c.risk, link: settingsPaneLink(c.pane) })),
    message:
      'The confirmation card is on Needs you (Mac and phone). Stop now and wait for the person. Their answer on the card applies or declines it; then call get_settings to confirm the value.',
  };
}

export async function setupGuideForAgent(
  params: { id?: unknown },
  ctx?: GuideContext,
): Promise<CheckedGuide | { guides: Array<{ id: string; title: string; summary: string }> } | { error: string }> {
  const id = typeof params.id === 'string' ? params.id.trim() : '';
  if (!id) return { guides: SETUP_GUIDES.map(({ id: gid, title, summary }) => ({ id: gid, title, summary })) };
  const guide = findSetupGuide(id);
  if (!guide) return { error: `No guide ${id}. Guides: ${SETUP_GUIDES.map((g) => g.id).join(', ')}` };
  return checkSetupGuide(guide, ctx);
}
