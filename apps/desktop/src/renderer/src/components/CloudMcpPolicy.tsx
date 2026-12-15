import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudMcpPolicyChange, CloudMcpPolicyView, McpToolList, McpToolMark, McpWriteMode } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';

/**
 * Settings → Cloud → MCP servers (docs/system/self-hosted-cloud.md §2.6, S3),
 * behind the Cloud workspaces (preview) switch like the rest of Settings →
 * Cloud. Per server in the cloud: on or off, its tool list (all tools, only
 * the checked ones, or all but the checked ones, from what the server last
 * listed), and the person's own marks (the server's hint, always ask, never
 * ask). Per project: `mcp-write` (ask, allow, never). Each change is one
 * operation to the cloud host, signed into this Mac's session; the phone can
 * change it later (not yet).
 *
 * Two rules from the follow-up review of #600:
 * - A mode change keeps what is allowed today (a denied tool stays out of an
 *   allow list). A change that widens access names what it widens and waits
 *   for the person to confirm.
 * - The controls stay locked from a change until the reload after it lands,
 *   so every edit starts from the host's latest policy.
 */

type Server = CloudMcpPolicyView['servers'][number];

/** Every tool the server adds later: allowed under "all" and "all but", not under "only". */
export const LATER_TOOLS = 'any tool the server adds later';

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

/**
 * The change for a new tool-list mode, keeping today's permissions on every
 * listed tool, and what it would newly allow (empty: nothing widens).
 */
export function toolModeChange(server: Server, mode: McpToolList['mode']): { change: CloudMcpPolicyChange; widens: string[] } {
  const current = server.tools;
  const listed = server.listed.map((t) => t.name);
  const allowedNow = listed.filter((name) => allowedBy(current, name));
  if (mode === 'all') {
    const widens = current.mode === 'all' ? [] : current.mode === 'deny' ? [...current.tools] : [...listed.filter((n) => !current.tools.includes(n)), LATER_TOOLS];
    return { change: { serverId: server.id, tools: { mode: 'all' } }, widens };
  }
  if (mode === 'allow') return { change: { serverId: server.id, tools: { mode: 'allow', tools: allowedNow } }, widens: [] };
  // deny: the listed tools not allowed today; tools the server adds later become allowed, which is wider than "only".
  const tools = listed.filter((n) => !allowedNow.includes(n));
  return { change: { serverId: server.id, tools: { mode: 'deny', tools } }, widens: current.mode === 'allow' ? [LATER_TOOLS] : [] };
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
 * One change: lock, send, reload, and unlock only once the reload has landed,
 * so the next edit is computed from the host's latest policy (5b). A change
 * while one is in flight is dropped.
 */
export async function applyPolicyChange(
  change: CloudMcpPolicyChange,
  deps: {
    inFlight: { current: boolean };
    setBusy: (busy: boolean) => void;
    setMessage: (message: string | null) => void;
    send: (change: CloudMcpPolicyChange) => Promise<{ ok: boolean; message: string }>;
    reload: () => Promise<void>;
  },
): Promise<void> {
  if (deps.inFlight.current) return;
  deps.inFlight.current = true;
  deps.setBusy(true);
  deps.setMessage(null);
  try {
    const result = await deps.send(change);
    if (!result.ok) deps.setMessage(result.message);
    await deps.reload();
  } finally {
    deps.inFlight.current = false;
    deps.setBusy(false);
  }
}

const projectName = (project: string) => (project ? (project.split('/').pop() ?? project) : 'All projects');

function hintText(t: Server['listed'][number]): string {
  if (t.destructiveHint) return 'server says: changes data';
  if (t.readOnlyHint) return 'server says: read-only';
  return 'server says nothing';
}

type Widening = { serverId: string; change: CloudMcpPolicyChange; widens: string[] };

export function CloudMcpPolicyPanel({
  view,
  busy,
  message,
  onChange,
  confirming = null,
}: {
  view: CloudMcpPolicyView;
  busy: boolean;
  message: string | null;
  onChange: (change: CloudMcpPolicyChange) => void;
  /** Tests: render with a widening waiting for confirmation. */
  confirming?: Widening | null;
}) {
  const [widening, setWidening] = useState<Widening | null>(confirming);
  const projects = policyProjects(view);
  const pickMode = (server: Server, mode: McpToolList['mode']) => {
    const { change, widens } = toolModeChange(server, mode);
    if (widens.length > 0) setWidening({ serverId: server.id, change, widens });
    else onChange(change);
  };
  return (
    <div className="settings-section settings-section-card cloud-mcp-policy">
      <div className="settings-section-title">MCP servers in your cloud</div>
      <p className="settings-hint">
        What cloud workspaces may call. A tool that changes data waits for your Allow in Needs you, unless its project allows it.
      </p>
      {view.servers.length === 0 ? <p className="settings-hint">None yet. Add one with Also in my cloud.</p> : null}
      {view.servers.map((server) => (
        <div key={server.id} className="cloud-mcp-server">
          <div className="settings-toggle-row">
            <div>
              <div className="settings-label">{server.name}</div>
              <p className="settings-hint">{projectName(server.project)}</p>
            </div>
            <button
              type="button"
              className={`settings-switch${server.enabled ? ' on' : ''}`}
              role="switch"
              aria-checked={server.enabled}
              aria-label={`${server.name} on in your cloud`}
              disabled={busy}
              onClick={() => onChange({ serverId: server.id, enabled: !server.enabled })}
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
              disabled={busy || !server.enabled || widening !== null}
              onChange={(e) => pickMode(server, e.target.value as McpToolList['mode'])}
            >
              <option value="all">All tools</option>
              <option value="allow">Only the checked tools</option>
              <option value="deny">All but the checked tools</option>
            </select>
          </div>
          {widening?.serverId === server.id ? (
            <div className="cloud-mcp-widen" role="alert">
              <p className="settings-hint">This allows {widening.widens.join(', ')}.</p>
              <div className="settings-actions">
                <button type="button" onClick={() => setWidening(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => {
                    onChange(widening.change);
                    setWidening(null);
                  }}
                >
                  Allow them
                </button>
              </div>
            </div>
          ) : null}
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
                        disabled={busy || server.tools.mode === 'all' || !server.enabled}
                        onChange={(e) => {
                          const change = toolCheckChange(server, tool.name, e.target.checked);
                          if (change) onChange(change);
                        }}
                      />
                      <span>{tool.name}</span>
                    </label>
                    <span className="settings-hint">{hintText(tool)}</span>
                    <select
                      aria-label={`When ${tool.name} is called`}
                      value={mark}
                      disabled={busy || !server.enabled}
                      onChange={(e) => onChange(markChange(server, tool.name, e.target.value === '' ? null : (e.target.value as McpToolMark)))}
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
                disabled={busy}
                onChange={(e) => onChange({ project, mcpWrite: e.target.value as McpWriteMode })}
              >
                {(Object.keys(MODE_TEXT) as McpWriteMode[]).map((m) => (
                  <option key={m} value={m}>
                    {MODE_TEXT[m]}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </>
      ) : null}
      {message ? <p className="settings-hint">{message}</p> : null}
    </div>
  );
}

/** Loads the policy from the cloud host and sends each change; the controls stay locked until the reload after it lands. */
export function CloudMcpPolicy() {
  const status = useCloudStatus();
  const [view, setView] = useState<CloudMcpPolicyView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    const next = await window.sideboard.getCloudMcpPolicy?.();
    if (next !== undefined) setView(next);
  }, []);
  useEffect(() => {
    if (status?.online && !status.hold) void load();
  }, [status?.online, status?.hold, load]);
  if (!view) return null;
  const onChange = (change: CloudMcpPolicyChange) =>
    void applyPolicyChange(change, { inFlight, setBusy, setMessage, send: (c) => window.sideboard.setCloudMcpPolicy(c), reload: load });
  return <CloudMcpPolicyPanel view={view} busy={busy} message={message} onChange={onChange} />;
}
