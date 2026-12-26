import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudMcpPolicyChange, CloudMcpPolicyView, McpToolList, McpToolMark, McpWriteMode, PolicyConfirmation } from '@sideboard-ai/core';
import { cloudMcpPolicyWidens } from '@sideboard/mcp-policy-widen';
import { useCloudStatus } from '../lib/cloud-status';
import { CLOUD_OFF_LABEL, CLOUD_SIGN_IN_LABEL } from './CloudMcpShare';

/**
 * Settings → Cloud → MCP servers (docs/system/self-hosted-cloud.md §2.6, S3),
 * shown once this Mac has approved a cloud host. Per server in the cloud: on or off, its tool list (all tools, only
 * the checked ones, or all but the checked ones, from what the server last
 * listed), and the person's own marks (the server's hint, always ask, never
 * ask). Per project: `mcp-write` (ask, allow, never). Each change is one
 * operation to the cloud host, signed into this Mac's session; the phone can
 * change it later (not yet).
 *
 * Rules from the reviews of #600:
 * - A mode change keeps what is allowed today (a denied tool stays out of an
 *   allow list).
 * - Every change goes with a confirmation: the policy version it was computed
 *   against and exactly what it newly allows (`cloudMcpPolicyWidens`, shared
 *   with main). A change that widens anything names it and waits for Allow.
 *   The main process recomputes both against the host's current policy and
 *   refuses a mismatch ("Policy changed, review again"); this panel is not
 *   the check.
 * - An open confirmation is recomputed whenever the policy reloads: kept only
 *   if it still widens exactly what it names, otherwise closed.
 * - The controls stay locked from a change until the reload after it lands,
 *   and while a confirmation is open.
 */

type Server = CloudMcpPolicyView['servers'][number];

/** A change waiting for the person's Allow, with what it names. `serverId` null: a project's mode. */
export type PolicyPrompt = { serverId: string | null; change: CloudMcpPolicyChange; confirmed: PolicyConfirmation };

const MODE_TEXT: Record<McpWriteMode, string> = {
  ask: 'Ask me (default)',
  allow: 'Allow without asking',
  never: 'Never',
};

/** Is this tool allowed by the list today? */
function allowedBy(list: McpToolList, tool: string): boolean {
  if (list.mode === 'all') return true;
  return list.mode === 'allow' ? list.tools.includes(tool) : !list.tools.includes(tool);
}

/** The change for a new tool-list mode, keeping today's permissions on every listed tool. */
export function toolModeChange(server: Server, mode: McpToolList['mode']): CloudMcpPolicyChange {
  const listed = server.listed.map((t) => t.name);
  const allowedNow = listed.filter((name) => allowedBy(server.tools, name));
  if (mode === 'all') return { serverId: server.id, tools: { mode: 'all' } };
  if (mode === 'allow') return { serverId: server.id, tools: { mode: 'allow', tools: allowedNow } };
  return { serverId: server.id, tools: { mode: 'deny', tools: listed.filter((n) => !allowedNow.includes(n)) } };
}

/** A new tool list with one tool checked or unchecked (in allow or deny mode). */
export function toolCheckChange(server: Server, tool: string, checked: boolean): CloudMcpPolicyChange | null {
  if (server.tools.mode === 'all') return null;
  const set = new Set(server.tools.tools);
  if (checked) set.add(tool);
  else set.delete(tool);
  return { serverId: server.id, tools: { mode: server.tools.mode, tools: [...set] } };
}

/** The person's mark for one tool: `null` goes back to the server's own hint. */
export function markChange(server: Server, tool: string, mark: McpToolMark | null): CloudMcpPolicyChange {
  return { serverId: server.id, marks: { [tool]: mark } };
}

/** The projects with a mode to choose: every server's project, and any already set. */
export function policyProjects(view: CloudMcpPolicyView): string[] {
  return [...new Set([...view.servers.map((s) => s.project), ...Object.keys(view.projects)])].filter(Boolean).sort();
}

/**
 * Every edit, before it goes anywhere: what it widens against this view. A
 * widening opens the confirmation; anything else is sent with an empty one.
 * Either way the confirmation carries the version it was computed against.
 */
export function planChange(view: CloudMcpPolicyView, change: CloudMcpPolicyChange): { send: PolicyPrompt } | { confirm: PolicyPrompt } {
  const widens = cloudMcpPolicyWidens(view, change);
  const prompt: PolicyPrompt = { serverId: change.serverId ?? null, change, confirmed: { base: view.version, widens } };
  return widens.length > 0 ? { confirm: prompt } : { send: prompt };
}

/** The policy reloaded: keep an open confirmation only if it widens exactly what it names; otherwise close it. */
export function reconcilePrompt(prompt: PolicyPrompt | null, view: CloudMcpPolicyView): PolicyPrompt | null {
  if (!prompt || prompt.confirmed.base === view.version) return prompt;
  const widens = cloudMcpPolicyWidens(view, prompt.change);
  const named = [...prompt.confirmed.widens].sort();
  const same = widens.length === named.length && [...widens].sort().every((w, i) => w === named[i]);
  return same && widens.length > 0 ? { ...prompt, confirmed: { base: view.version, widens } } : null;
}

/**
 * One change: lock, send, reload, and unlock only once the reload has landed,
 * so the next edit is computed from the host's latest policy (5b). A change
 * while one is in flight is dropped.
 */
export async function applyPolicyChange(
  prompt: PolicyPrompt,
  deps: {
    inFlight: { current: boolean };
    setBusy: (busy: boolean) => void;
    setMessage: (message: string | null) => void;
    send: (change: CloudMcpPolicyChange, confirmed: PolicyConfirmation) => Promise<{ ok: boolean; message: string }>;
    reload: () => Promise<void>;
  },
): Promise<void> {
  if (deps.inFlight.current) return;
  deps.inFlight.current = true;
  deps.setBusy(true);
  deps.setMessage(null);
  try {
    const result = await deps.send(prompt.change, prompt.confirmed);
    if (!result.ok) deps.setMessage(result.message);
    await deps.reload();
  } finally {
    deps.inFlight.current = false;
    deps.setBusy(false);
  }
}

/** An edit from the panel: open the confirmation when it widens, otherwise send it. */
export function requestPolicyChange(
  view: CloudMcpPolicyView,
  change: CloudMcpPolicyChange,
  deps: { openPrompt: (prompt: PolicyPrompt) => void; apply: (prompt: PolicyPrompt) => void },
): void {
  const plan = planChange(view, change);
  if ('confirm' in plan) deps.openPrompt(plan.confirm);
  else deps.apply(plan.send);
}

const projectName = (project: string) => (project ? (project.split('/').pop() ?? project) : 'All projects');

function hintText(t: Server['listed'][number]): string {
  if (t.destructiveHint) return 'server says: changes data';
  if (t.readOnlyHint) return 'server says: read-only';
  return 'server says nothing';
}

function Confirm({ prompt, busy, onConfirm, onCancel }: { prompt: PolicyPrompt; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="cloud-mcp-widen" role="alert">
      <p className="settings-hint">This allows {prompt.confirmed.widens.join(', ')}.</p>
      <div className="settings-actions">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={busy} onClick={onConfirm}>
          Allow them
        </button>
      </div>
    </div>
  );
}

export function CloudMcpPolicyPanel({
  view,
  busy,
  message,
  prompt,
  needsSignIn = [],
  onRequest,
  onConfirm,
  onCancel,
}: {
  view: CloudMcpPolicyView;
  busy: boolean;
  message: string | null;
  /** A widening waiting for the person's Allow; every control is locked while it is open. */
  prompt: PolicyPrompt | null;
  /** Ids of servers whose sign-in on the host stopped working. */
  needsSignIn?: string[];
  onRequest: (change: CloudMcpPolicyChange) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const projects = policyProjects(view);
  const locked = busy || prompt !== null;
  const confirm = prompt ? <Confirm prompt={prompt} busy={busy} onConfirm={onConfirm} onCancel={onCancel} /> : null;
  return (
    <div className="settings-section settings-section-card cloud-mcp-policy">
      <div className="settings-section-title">MCP servers in your cloud</div>
      <p className="settings-hint">
        What cloud workspaces may call. A tool that changes data waits for your Allow in Needs you, unless its project allows it.
      </p>
      {view.servers.length === 0 ? <p className="settings-hint">None yet. Servers under Connectors are shared unless marked This Mac only.</p> : null}
      {view.servers.map((server) => (
        <div key={server.id} className="cloud-mcp-server">
          <div className="settings-toggle-row">
            <div>
              <div className="settings-label">{server.name}</div>
              <p className="settings-hint">
                {[projectName(server.project), server.enabled ? null : CLOUD_OFF_LABEL, server.enabled && needsSignIn.includes(server.id) ? CLOUD_SIGN_IN_LABEL : null]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
            <button
              type="button"
              className={`settings-switch${server.enabled ? ' on' : ''}`}
              role="switch"
              aria-checked={server.enabled}
              aria-label={`${server.name} on in your cloud`}
              disabled={locked}
              onClick={() => onRequest({ serverId: server.id, enabled: !server.enabled })}
            >
              <span className="settings-switch-knob" />
            </button>
          </div>
          <div className="settings-key-row">
            <label className="settings-hint" htmlFor={`mcp-tools-${server.id}`}>
              Tools
            </label>
            <select
              id={`mcp-tools-${server.id}`}
              value={server.tools.mode}
              disabled={locked || !server.enabled}
              onChange={(e) => onRequest(toolModeChange(server, e.target.value as McpToolList['mode']))}
            >
              <option value="all">All tools</option>
              <option value="allow">Only the checked tools</option>
              <option value="deny">All but the checked tools</option>
            </select>
          </div>
          {prompt?.serverId === server.id ? confirm : null}
          {server.listed.length === 0 ? (
            <p className="settings-hint">Its tools show here after an agent in a cloud workspace lists them.</p>
          ) : (
            <div className="cloud-mcp-tools">
              {server.listed.map((tool) => {
                const checked = server.tools.mode !== 'all' && server.tools.tools.includes(tool.name);
                const mark = server.marks[tool.name] ?? '';
                return (
                  <div key={tool.name} className="cloud-mcp-tool">
                    <label className="cloud-mcp-tool-name">
                      <input
                        type="checkbox"
                        checked={server.tools.mode === 'all' ? true : checked}
                        disabled={locked || server.tools.mode === 'all' || !server.enabled}
                        onChange={(e) => {
                          const change = toolCheckChange(server, tool.name, e.target.checked);
                          if (change) onRequest(change);
                        }}
                      />
                      <span>{tool.name}</span>
                    </label>
                    <span className="settings-hint">{hintText(tool)}</span>
                    <select
                      aria-label={`When ${tool.name} is called`}
                      value={mark}
                      disabled={locked || !server.enabled}
                      onChange={(e) => onRequest(markChange(server, tool.name, e.target.value === '' ? null : (e.target.value as McpToolMark)))}
                    >
                      <option value="">Follow the server’s hint</option>
                      <option value="destructive">Changes data: ask</option>
                      <option value="safe">Safe: don’t ask</option>
                    </select>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}
      {projects.length > 0 ? (
        <>
          <div className="settings-label cloud-mcp-projects-title">Tools that change data, per project</div>
          {projects.map((project) => (
            <div key={project} className="settings-key-row">
              <label className="settings-hint" htmlFor={`mcp-write-${project}`}>
                {projectName(project)}
              </label>
              <select
                id={`mcp-write-${project}`}
                value={view.projects[project] ?? 'ask'}
                disabled={locked}
                onChange={(e) => onRequest({ project, mcpWrite: e.target.value as McpWriteMode })}
              >
                {(Object.keys(MODE_TEXT) as McpWriteMode[]).map((m) => (
                  <option key={m} value={m}>
                    {MODE_TEXT[m]}
                  </option>
                ))}
              </select>
            </div>
          ))}
          {prompt && prompt.serverId === null ? confirm : null}
        </>
      ) : null}
      {message ? <p className="settings-hint">{message}</p> : null}
    </div>
  );
}

/** Loads the policy from the cloud host and sends each change with its confirmation; locked until the reload after it lands. */
export function CloudMcpPolicy() {
  const status = useCloudStatus();
  const [view, setView] = useState<CloudMcpPolicyView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<PolicyPrompt | null>(null);
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    const next = await window.sideboard.getCloudMcpPolicy?.();
    if (next !== undefined) setView(next);
  }, []);
  // Reloaded when the Mac learns of a switch or a dead sign-in, so this panel and Connectors agree.
  const shares = Object.entries(status?.mcpShare?.servers ?? {});
  const needsSignIn = shares.filter(([, s]) => s.state === 'needs-sign-in').map(([id]) => id);
  const reported = shares.filter(([, s]) => s.state === 'off-in-cloud' || s.state === 'needs-sign-in').map(([id, s]) => `${id}:${s.state}`).join(',');
  useEffect(() => {
    if (status?.online && !status.hold) void load();
  }, [status?.online, status?.hold, reported, load]);
  // Whenever the policy changes, an open confirmation is recomputed against it, or closed.
  useEffect(() => {
    if (!view || !prompt) return;
    const next = reconcilePrompt(prompt, view);
    if (next === prompt) return;
    setPrompt(next);
    if (!next) setMessage('Policy changed, review again.');
  }, [view, prompt]);
  if (!view) return null;
  const apply = (p: PolicyPrompt) =>
    void applyPolicyChange(p, { inFlight, setBusy, setMessage, send: (c, confirmed) => window.sideboard.setCloudMcpPolicy(c, confirmed), reload: load });
  return (
    <CloudMcpPolicyPanel
      view={view}
      busy={busy}
      message={message}
      prompt={prompt}
      needsSignIn={needsSignIn}
      onRequest={(change) => requestPolicyChange(view, change, { openPrompt: setPrompt, apply })}
      onConfirm={() => {
        if (prompt) apply(prompt);
        setPrompt(null);
      }}
      onCancel={() => setPrompt(null)}
    />
  );
}
