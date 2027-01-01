import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { CloudPromptFile, CloudPromptReview, InventoryAnswers } from '@sideboard-ai/core';
import { SiteLink } from './SiteLink';

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="cloud-review-part">
      <h4>{title}</h4>
      {children}
    </div>
  );
}

function Lines({ lines }: { lines: string[] }) {
  return (
    <ul>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function Files({ files, remove }: { files: CloudPromptFile[]; remove?: (path: string) => ReactNode }) {
  return (
    <ul>
      {files.map((file) => (
        <li key={file.path}>
          <code>{file.path}</code>
          {file.why ? <span className="settings-hint"> {file.why}</span> : null}
          {remove ? <> {remove(file.path)}</> : null}
        </li>
      ))}
    </ul>
  );
}

function Check({ label, checked, disabled, onChange, children }: { label: string; checked: boolean; disabled: boolean; onChange: (on: boolean) => void; children?: ReactNode }) {
  return (
    <div>
      <label className="settings-check-row">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
      {children}
    </div>
  );
}

const toggled = (all: string[], one: string, on: boolean) => (on ? [...all.filter((x) => x !== one), one] : all.filter((x) => x !== one));

/**
 * What one cloud run would use, shown once before anything is sent. Every query
 * is in full. A choice the person makes reads it all again, so what is approved
 * is what is on screen.
 */
export function ContinueReview({
  review,
  working,
  error,
  onAnswers,
  onApprove,
  onClose,
}: {
  review: CloudPromptReview;
  working: boolean;
  error: string | null;
  onAnswers: (answers: InventoryAnswers) => void;
  onApprove: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    // Before the editor under this one sees it.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const { answers, vercel, supabase, blockers } = review;
  const answer = (patch: InventoryAnswers) => onAnswers({ ...answers, ...patch });
  const { without, instructions } = review;
  const chosenProjects = vercel?.projects.filter((p) => p.selected).map((p) => p.id) ?? [];
  const accepted = review.unchecked.filter((u) => u.accepted).map((u) => u.id);
  const allowed = review.functions.filter((f) => f.allowed).map((f) => f.name);
  // Each query it goes without is already listed on its own, to accept.
  const notChecked = review.notCovered.filter((line) => !review.unchecked.some((u) => u.what === line));
  const may = [
    review.open ? 'Reaches the whole web.' : `Sites it reaches besides your connections: ${review.sites.join(', ') || 'none'}.`,
    ...review.limits,
    ...(review.tools.length ? [`Tools: ${review.tools.join(', ')}`] : []),
    ...(review.mcp.length ? [`MCP servers: ${review.mcp.join(', ')}`] : []),
    ...(review.keys.length ? [`Keys: ${review.keys.join(', ')}`] : []),
  ];

  return createPortal(
    <div className="modal-backdrop cloud-review">
      <div className="modal automations-modal" role="dialog" aria-modal="true" aria-labelledby="cloud-review-title">
        <h3 id="cloud-review-title">Continue “{review.name}” in your cloud</h3>
        <p className="settings-hint">
          {[review.when, review.agent, review.project].filter(Boolean).join(' · ')}
        </p>

        {blockers.length > 0 && (
          <div className="settings-error cloud-review-part" role="alert">
            It can’t be switched on yet:
            <Lines lines={blockers} />
          </div>
        )}

        <Part title="What leaves your Mac">
          <Lines lines={review.leaves} />
          <p className="cloud-review-risk">{review.risk}</p>
        </Part>

        {vercel && (
          <Part title="Vercel projects it may read">
            {(vercel.teams.length > 1 || !vercel.teamId) && (
              <label className="settings-field">
                Team
                <select
                  className="settings-select"
                  value={vercel.teamId ?? ''}
                  disabled={working}
                  onChange={(e) => answer({ vercel: { teamId: e.target.value, projects: [] } })}
                >
                  {!vercel.teamId && <option value="">Choose a team</option>}
                  {vercel.teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="cloud-review-picks">
              {vercel.projects.map((project) => (
                <Check
                  key={project.id}
                  label={project.name}
                  checked={project.selected}
                  disabled={working || (!project.selected && chosenProjects.length >= vercel.max)}
                  onChange={(on) => answer({ vercel: { teamId: vercel.teamId!, projects: toggled(chosenProjects, project.id, on) } })}
                />
              ))}
            </div>
            {chosenProjects.length >= vercel.max && <p className="settings-hint">A run reads at most {vercel.max} projects.</p>}
            {vercel.more && <p className="settings-hint">Not every project of the team is listed.</p>}
          </Part>
        )}

        {supabase && (
          <Part title="Supabase projects it may query">
            <ul>
              {supabase.found.map((project) => (
                <li key={project.id}>{project.name}</li>
              ))}
            </ul>
            {supabase.choose && (
              <label className="settings-field">
                {supabase.found.length ? 'One more that its code does not name' : 'Its code does not name it'}
                <select
                  className="settings-select"
                  value={answers.supabaseProject ?? ''}
                  disabled={working}
                  onChange={(e) => answer({ supabaseProject: e.target.value })}
                >
                  <option value="" disabled>
                    Choose a project
                  </option>
                  {supabase.choose.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </Part>
        )}

        {(review.postsTo || review.postChoices.length > 0) && (
          <Part title="Chat it posts to">
            {review.postChoices.length > 0 ? (
              <select
                className="settings-select"
                value={answers.postChatId ?? ''}
                disabled={working}
                onChange={(e) => answer({ postChatId: e.target.value })}
              >
                <option value="" disabled>
                  Choose a chat
                </option>
                {review.postChoices.map((chat) => (
                  <option key={chat.id} value={chat.id}>
                    {chat.title}
                  </option>
                ))}
              </select>
            ) : (
              <p>{review.postsTo!.title}</p>
            )}
          </Part>
        )}

        {review.unchecked.length > 0 && (
          <Part title="Tick to accept: it goes without these">
            {review.unchecked.map((item) => (
              <Check
                key={item.id}
                label={item.what}
                checked={item.accepted}
                disabled={working}
                onChange={(on) => answer({ accepted: toggled(accepted, item.id, on) })}
              />
            ))}
          </Part>
        )}

        {review.functions.length > 0 && (
          <Part title="Functions of your project it may call">
            {review.functions.map((fn) => (
              <Check
                key={fn.name}
                label={fn.name}
                checked={fn.allowed}
                disabled={working}
                onChange={(on) => answer({ functions: toggled(allowed, fn.name, on) })}
              >
                {fn.queries.map((text) => (
                  <pre key={text} className="automation-report-text">
                    {text}
                  </pre>
                ))}
              </Check>
            ))}
          </Part>
        )}

        <Part title="What a run may do">
          <Lines lines={may} />
          {review.command ? (
            <pre className="automation-report-text">{review.command}</pre>
          ) : (
            <p className="settings-hint">No fixed command: the agent decides what to run, so a skipped check goes unnoticed.</p>
          )}
        </Part>

        {review.queries.length > 0 && (
          <Part title={`Queries (${review.queries.length})`}>
            {review.queries.map((query, index) => (
              <div key={`${index}-${query.text}`}>
                <span className="settings-hint">{query.project}</span>
                <pre className="automation-report-text">{query.text}</pre>
              </div>
            ))}
          </Part>
        )}

        {review.source.length > 0 && (
          <Part title="Files">
            <Files files={review.source} />
          </Part>
        )}
        {review.state.length > 0 && (
          <Part title="State it keeps">
            <Files files={review.state} />
          </Part>
        )}
        {instructions.length > 0 && (
          <Part title="Instruction and memory files">
            <Files files={instructions} />
          </Part>
        )}
        {(review.outside.length > 0 || without.length > 0) && (
          <Part title="Instruction files from outside its folders">
            <Files
              files={review.outside}
              remove={(path) => (
                <button type="button" className="settings-link" disabled={working} onClick={() => answer({ without: [...without, path] })}>
                  Remove
                </button>
              )}
            />
            <Files
              files={without.map((path) => ({ path, why: 'Left out.' }))}
              remove={(path) => (
                <button type="button" className="settings-link" disabled={working} onClick={() => answer({ without: without.filter((p) => p !== path) })}>
                  Put back
                </button>
              )}
            />
          </Part>
        )}

        <Part title="Prompt">
          <pre className="automation-report-text">{review.prompt}</pre>
          {review.attachments.length > 0 && <p className="settings-hint">Attached: {review.attachments.join(', ')}</p>}
        </Part>

        {review.cannotFollow.length > 0 && (
          <Part title="What cannot follow">
            <Lines lines={review.cannotFollow} />
          </Part>
        )}
        {notChecked.length > 0 && (
          <Part title="Not checked">
            <Lines lines={notChecked} />
          </Part>
        )}

        <div className="cloud-review-foot">
          {error && <div className="settings-error">{error}</div>}
          <p className="settings-hint" role="status">
            {working ? 'Reading it again…' : `A trial run comes first.${review.command ? ' It runs your command once, as a real run would.' : ''}`} <SiteLink page="continueInCloud">What this does</SiteLink>
          </p>
          <div className="settings-actions">
            <button type="button" className="primary" disabled={working || blockers.length > 0} onClick={onApprove}>
              Approve
            </button>
            <button type="button" onClick={onClose}>
              Cancel
            </button>
            {error && (
              <button type="button" disabled={working} onClick={() => onAnswers(answers)}>
                Read again
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
