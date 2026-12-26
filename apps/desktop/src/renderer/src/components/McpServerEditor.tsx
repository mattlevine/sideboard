import { useState } from 'react';
import type {
  McpServerInput,
  McpServerRecord,
  McpServerScope,
  McpServerTransport,
  Workspace,
} from '@sideboard-ai/core';
import { argsForSave, joinMcpArgs, repoKey } from '../lib/mcp-server-args';

type Row = { key: string; value: string; saved: boolean };

function rowsFor(keys: string[] | undefined): Row[] {
  return (keys ?? []).map((key) => ({ key, value: '', saved: true }));
}

/** Add / edit one MCP server. Saved values never come back: a blank saved row keeps its value. */
export function McpServerEditor({
  server,
  projects,
  busy,
  cloud,
  onSave,
  onCancel,
}: {
  server: McpServerRecord | null;
  projects: Workspace[];
  busy: boolean;
  /** This Mac has a cloud host: a new server can be kept off it from the start. */
  cloud?: boolean;
  onSave: (input: McpServerInput) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(server?.name ?? '');
  const [transport, setTransport] = useState<McpServerTransport>(server?.transport ?? 'stdio');
  const [command, setCommand] = useState(server?.command ?? '');
  const [args, setArgs] = useState(joinMcpArgs(server?.args));
  // Untouched Arguments field: save the stored array, never a re-split of its text.
  const [argsEdited, setArgsEdited] = useState(false);
  const [url, setUrl] = useState(server?.url ?? '');
  const [scope, setScope] = useState<McpServerScope>(server?.scope ?? { kind: 'all' });
  const [env, setEnv] = useState<Row[]>(rowsFor(server?.envKeys));
  const [headers, setHeaders] = useState<Row[]>(rowsFor(server?.headerKeys));
  const [macOnly, setMacOnly] = useState(false);

  const rows = transport === 'stdio' ? env : headers;
  const setRows = transport === 'stdio' ? setEnv : setHeaders;
  const ready =
    name.trim() !== '' && (transport === 'stdio' ? command.trim() !== '' : url.trim() !== '');

  function submit() {
    const toInput = (list: Row[]) =>
      list
        .filter((r) => r.key.trim())
        .map((r) => (r.saved && !r.value ? { key: r.key.trim() } : { key: r.key.trim(), value: r.value }));
    onSave({
      ...(server ? { id: server.id } : {}),
      name: name.trim(),
      // No `enabled`: the store keeps the persisted switch (a new server starts on).
      ...(macOnly ? { macOnly } : {}),
      scope,
      transport,
      ...(transport === 'stdio'
        ? { command: command.trim(), args: argsForSave(server?.args, args, argsEdited), env: toInput(env) }
        : { url: url.trim(), headers: toInput(headers) }),
    });
  }

  const scopeValue = scope.kind === 'all' ? '' : scope.repo;
  return (
    <div className="settings-section settings-section-card" style={{ gap: 12 }}>
      <div className="settings-section-title">{server ? `Edit ${server.name}` : 'Add MCP server'}</div>
      <label className="settings-field">
        <span className="settings-label">Name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="everything"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <div className="settings-field">
        <span className="settings-label">Type</span>
        <div className="settings-actions">
          {(
            [
              ['stdio', 'Local (stdio)'],
              ['http', 'Remote (HTTP)'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={transport === id ? 'primary' : ''}
              aria-pressed={transport === id}
              onClick={() => setTransport(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {transport === 'stdio' ? (
        <>
          <label className="settings-field">
            <span className="settings-label">Command</span>
            <input
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="npx"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="settings-field">
            <span className="settings-label">Arguments</span>
            <input
              value={args}
              onChange={(e) => {
                setArgs(e.target.value);
                setArgsEdited(true);
              }}
              placeholder="-y @modelcontextprotocol/server-everything"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </>
      ) : (
        <label className="settings-field">
          <span className="settings-label">URL (Streamable HTTP)</span>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/mcp"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      )}
      <div className="settings-field">
        <span className="settings-label">{transport === 'stdio' ? 'Environment' : 'Headers'}</span>
        {rows.map((row, i) => (
          <div key={i} className="settings-key-row">
            <input
              value={row.key}
              onChange={(e) =>
                setRows(rows.map((r, j) => (j === i ? { ...r, key: e.target.value, saved: false } : r)))
              }
              placeholder={transport === 'stdio' ? 'API_TOKEN' : 'Authorization'}
              autoComplete="off"
              spellCheck={false}
              style={{ flex: '0 0 38%' }}
            />
            <input
              type="password"
              value={row.value}
              onChange={(e) =>
                setRows(rows.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))
              }
              placeholder={row.saved ? 'Saved — leave blank to keep' : transport === 'stdio' ? 'value' : 'Bearer …'}
              autoComplete="off"
            />
            <button
              type="button"
              className="settings-inline-btn"
              aria-label={`Remove ${row.key || 'row'}`}
              onClick={() => setRows(rows.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
        ))}
        <div>
          <button
            type="button"
            className="settings-inline-btn"
            onClick={() => setRows([...rows, { key: '', value: '', saved: false }])}
          >
            {transport === 'stdio' ? 'Add variable' : 'Add header'}
          </button>
        </div>
        <p className="settings-hint">
          Values are encrypted on this Mac and never written to settings.{' '}
          {transport === 'stdio'
            ? 'The server gets them when an agent starts it.'
            : 'Sideboard adds them to each call; agents never see them. Use Connect instead when the server signs in with OAuth.'}
        </p>
      </div>
      <label className="settings-field">
        <span className="settings-label">Scope</span>
        <select
          className="settings-select"
          value={scopeValue}
          onChange={(e) =>
            setScope(e.target.value ? { kind: 'project', repo: e.target.value } : { kind: 'all' })
          }
        >
          <option value="">All projects</option>
          <optgroup label="This project only">
            {projects.map((p) => (
              <option key={p.path} value={repoKey(p.path)}>
                {p.name}
              </option>
            ))}
            {scope.kind === 'project' && !projects.some((p) => repoKey(p.path) === scope.repo) ? (
              <option value={scope.repo}>{scope.repo} (not registered)</option>
            ) : null}
          </optgroup>
        </select>
      </label>
      {cloud && !server ? (
        <div>
          <label className="cloud-approve-item">
            <input type="checkbox" checked={macOnly} onChange={() => setMacOnly(!macOnly)} />
            <span>This Mac only</span>
          </label>
          <p className="settings-hint">Unchecked, your cloud workspaces can call it too.</p>
        </div>
      ) : null}
      <div className="settings-actions">
        <button type="button" className="primary" disabled={busy || !ready} onClick={submit}>
          {server ? 'Save' : 'Add server'}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
