import { TOOL_KINDS, type RequestForm, type ToolForm } from './cloud-responder-form';

const METHODS: RequestForm['method'][] = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

function Text(props: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; hint?: string; mono?: boolean }) {
  return (
    <label className="settings-field">
      {props.label}
      <input
        className={`settings-history-search${props.mono === false ? '' : ' automation-command-input'}`}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        spellCheck={false}
      />
      {props.hint ? <span className="settings-hint">{props.hint}</span> : null}
    </label>
  );
}

function Lines(props: { label: string; value: string; onChange: (v: string) => void; placeholder: string; hint?: string }) {
  return (
    <label className="settings-field">
      {props.label}
      <textarea
        className="settings-history-search automation-command-input automation-state-input"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        spellCheck={false}
        rows={2}
      />
      {props.hint ? <span className="settings-hint">{props.hint}</span> : null}
    </label>
  );
}

function Request(props: { label: string; request: RequestForm; methods: RequestForm['method'][]; onChange: (r: RequestForm) => void }) {
  const set = (next: Partial<RequestForm>) => props.onChange({ ...props.request, ...next });
  return (
    <>
      <div className="automation-responder-request">
        <label className="settings-field">
          {props.label} method
          <select value={props.request.method} onChange={(e) => set({ method: e.target.value as RequestForm['method'] })}>
            {props.methods.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <Text label={`${props.label} URL`} value={props.request.url} onChange={(url) => set({ url })} placeholder="https://api.example.com/blocks" />
      </div>
      <Lines label={`${props.label} headers`} value={props.request.headers} onChange={(headers) => set({ headers })} placeholder="authorization: Bearer {key}" />
      <Lines label={`${props.label} body (optional)`} value={props.request.body} onChange={(body) => set({ body })} placeholder='{"ip":"{value}"}' />
    </>
  );
}

/** One action or lookup: a ready-made one's few fields, or a request written out. */
export function CloudResponderTool({ tool, onChange, onRemove }: { tool: ToolForm; onChange: (t: ToolForm) => void; onRemove: () => void }) {
  const set = (next: Partial<ToolForm>) => onChange({ ...tool, ...next });
  const title = TOOL_KINDS.find(([kind]) => kind === tool.kind)?.[1] ?? tool.kind;
  const custom = tool.kind === 'action' || tool.kind === 'lookup';
  const acts = tool.kind === 'action' || tool.kind === 'vercel-block' || tool.kind === 'supabase-ban';
  return (
    <fieldset className="automation-responder-tool">
      <legend>{title}</legend>
      {tool.kind === 'vercel-block' ? (
        <>
          <Text label="Vercel project id" value={tool.projectId} onChange={(projectId) => set({ projectId })} placeholder="prj_…" />
          <Text label="Vercel team id" value={tool.teamId} onChange={(teamId) => set({ teamId })} placeholder="team_…" />
          <Text label="Hostname" value={tool.hostname} onChange={(hostname) => set({ hostname })} placeholder="* for every one" />
        </>
      ) : null}
      {tool.kind === 'supabase-ban' || tool.kind === 'supabase-account' ? (
        <>
          <Text label="Supabase project ref" value={tool.projectRef} onChange={(projectRef) => set({ projectRef })} placeholder="project ref" />
          <label className="settings-check-row">
            <input type="checkbox" checked={tool.legacyServiceRole} onChange={(e) => set({ legacyServiceRole: e.target.checked })} />
            The key is a legacy service_role key
          </label>
        </>
      ) : null}
      {custom ? (
        <>
          <Text label="Name" value={tool.name} onChange={(name) => set({ name })} placeholder="disable_key" hint="Letters, digits, _ and -." />
          <Text label="What it does, for the model" value={tool.description} onChange={(description) => set({ description })} mono={false} />
          <label className="settings-field">
            The one value the model may fill in as {'{value}'}
            <select value={tool.value} onChange={(e) => set({ value: e.target.value as ToolForm['value'] })}>
              <option value="address">A public IP address</option>
              <option value="account">An account id</option>
              <option value="key">A key id</option>
            </select>
          </label>
          <Request
            label="Request"
            request={tool.run}
            methods={tool.kind === 'lookup' ? ['GET', 'POST'] : METHODS.filter((m) => m !== 'DELETE')}
            onChange={(run) => set({ run })}
          />
        </>
      ) : null}
      {tool.kind === 'action' ? (
        <>
          <label className="settings-check-row">
            <input type="checkbox" checked={tool.canUndo} onChange={(e) => set({ canUndo: e.target.checked })} />
            It can be undone
          </label>
          {tool.canUndo ? <Request label="Undo" request={tool.undo} methods={METHODS} onChange={(undo) => set({ undo })} /> : null}
        </>
      ) : null}
      <Text label="Key name" value={tool.keyName} onChange={(keyName) => set({ keyName })} placeholder="VENDOR_KEY" hint="Its value goes under Keys below." />
      <Text label="At most per alert" value={tool.maxPerAlert} onChange={(maxPerAlert) => set({ maxPerAlert })} />
      {acts ? <Text label="At most per day" value={tool.maxPerDay} onChange={(maxPerDay) => set({ maxPerDay })} /> : null}
      <div className="settings-actions">
        <button type="button" onClick={onRemove}>
          Remove
        </button>
      </div>
    </fieldset>
  );
}
