/**
 * The autonomy dial card for Settings → Projects: one row per kind, tagged
 * Changed when set on this page (one project, or all projects) or From … when
 * inherited, with a reset that names what then applies.
 */
import type { ReactNode } from 'react';
import { normalizeOutboundPolicy, type OutboundPoliciesPatch, type OutboundPolicy } from '@sideboard/outbound-autonomy';
import {
  FOLLOW,
  OUTBOUND_DIAL_LABELS,
  OUTBOUND_POLICY_LABELS,
  choicePatch,
  dialChoice,
  dialOrigin,
  followLabel,
  type DialChoice,
  type DialKind,
  type DialLevel,
  type DialRow,
} from './project-settings-scope';

/** The autonomy dial: a hint for each choice of each enforced kind. */
const OUTBOUND_HINTS: Record<DialKind, Record<OutboundPolicy, string>> = {
  merge: {
    allow: 'Agents merge pull requests without asking, including when an orchestrator tells them to.',
    never: 'Agents never merge, even when you ask. Merge on GitHub yourself.',
    ask: 'A merge you ask for (the Merge button, or typing “merge” in the chat or its orchestrator) goes straight through. A merge an agent starts waits on Needs you with Merge and Don’t merge.',
  },
  announce: {
    allow: 'Agents post a ship note to X after a merge without asking.',
    never: 'Agents never post to X. After a merge they record a skip instead.',
    ask: 'The exact post waits on Needs you with Post and Don’t post. Nothing reaches X until you tap Post.',
  },
  comment: {
    allow: 'Agents comment on pull requests, issues, and tickets without asking.',
    never: 'Agents never post a comment; they give you the text in chat instead.',
    ask: 'The exact comment waits on Needs you with Post and Don’t post. Nothing reaches GitHub, Linear, or AbleTime until you tap Post.',
  },
  image: {
    allow: 'Agents add screenshots to pull requests without asking.',
    never: 'Agents never upload an image. Pull requests go out with text only.',
    ask: 'The exact images and caption wait on Needs you with Upload and Don’t upload. Nothing reaches GitHub until you tap Upload.',
  },
};

const POLICIES = Object.keys(OUTBOUND_POLICY_LABELS) as OutboundPolicy[];

/**
 * The tag beside a dial row's label: Changed for a choice made on this page
 * (`level`), or From … for a value inherited from a parent or all projects.
 */
function DialSourceTag({ row, level, nameOf }: { row: DialRow; level: DialLevel; nameOf: (key: string) => string }) {
  if (row.source === level) {
    return (
      <span className="settings-override-tag" title="Changed from the default on this page">
        Changed
      </span>
    );
  }
  const origin = dialOrigin(row, nameOf);
  if (!origin) return null;
  return (
    <span className="settings-override-tag inherited" title={`Set ${origin.replace(/^from /, 'in ')}`}>
      {origin.charAt(0).toUpperCase() + origin.slice(1)}
    </span>
  );
}

/**
 * One dial row, showing what core enforces: a choice made on this page
 * (Changed), a parent project's or all projects' (From …), or Ask. Reset
 * clears this page's choice and names what then applies.
 */
function OutboundPolicyField({
  row,
  level,
  resetTo,
  nameOf,
  busy,
  onChange,
}: {
  row: DialRow;
  level: DialLevel;
  /** What clearing this page's choice resolves to. */
  resetTo: () => DialRow;
  nameOf: (key: string) => string;
  busy?: boolean;
  onChange: (choice: DialChoice) => void;
}) {
  const { kind, policy } = row;
  const inherited = level === 'own' || row.source === level ? resetTo() : null;
  const reset = row.source === level ? inherited : null;
  const resetOrigin = reset ? dialOrigin(reset, nameOf) : '';
  return (
    <div className="settings-dial-field">
      <label className="settings-field">
        <span className="settings-dial-label">
          {OUTBOUND_DIAL_LABELS[kind]}
          <DialSourceTag row={row} level={level} nameOf={nameOf} />
        </span>
        <select
          className="settings-post-policy"
          value={dialChoice(row, level)}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.value === FOLLOW ? FOLLOW : normalizeOutboundPolicy(e.target.value);
            if (next) onChange(next);
          }}
        >
          {level === 'own' && inherited ? <option value={FOLLOW}>{followLabel(inherited, nameOf)}</option> : null}
          {POLICIES.map((value) => (
            <option key={value} value={value}>
              {OUTBOUND_POLICY_LABELS[value]}
            </option>
          ))}
        </select>
      </label>
      <p className="settings-hint">
        {OUTBOUND_HINTS[kind][policy]}
        {reset ? (
          <>
            {' '}
            <button type="button" className="settings-link" disabled={busy} onClick={() => onChange(FOLLOW)}>
              Reset to {OUTBOUND_POLICY_LABELS[reset.policy]}
              {resetOrigin ? ` (${resetOrigin})` : ''}
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}

/**
 * The autonomy dial card: a lead, Reset all when more than one kind is set on
 * this page, and one row per kind.
 */
export function AutonomyCard({
  title = 'Autonomy',
  lead,
  rows,
  level,
  resetTo,
  nameOf,
  busy,
  onSave,
}: {
  title?: string;
  lead: ReactNode;
  rows: DialRow[];
  level: DialLevel;
  resetTo: (kind: DialKind) => DialRow;
  nameOf: (key: string) => string;
  busy?: boolean;
  onSave: (patch: OutboundPoliciesPatch) => void;
}) {
  const setHere = rows.filter((r) => r.source === level);
  return (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">{title}</div>
      <p className="settings-hint">
        {lead}
        {setHere.length > 1 ? (
          <>
            {' '}
            <button
              type="button"
              className="settings-link"
              disabled={busy}
              onClick={() => onSave(Object.fromEntries(setHere.map((r) => [r.kind, null])))}
            >
              Reset all
            </button>
          </>
        ) : null}
      </p>
      {rows.map((row) => (
        <OutboundPolicyField
          key={row.kind}
          row={row}
          level={level}
          resetTo={() => resetTo(row.kind)}
          nameOf={nameOf}
          busy={busy}
          onChange={(choice) => onSave(choicePatch(row.kind, choice))}
        />
      ))}
    </div>
  );
}
