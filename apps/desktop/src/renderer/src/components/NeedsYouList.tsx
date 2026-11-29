import { useState } from 'react';
import type { AgentDecision, Thread, Workspace } from '@sideboard-ai/core';
import {
  formatPlanQuestionAnswers,
  type PlanQuestion,
  type PlanQuestionAnswer,
} from '@sideboard/plan-ask-user';
import { workspaceNameLabel, worktreeAnchorLabel } from '@sideboard/worktree-labels';
import { threadDisplayTitle } from '../lib/global-workspace';
import type { NeedsYouChat } from '../lib/home-board';
import { approveNeedsYouPlan, sendNeedsYouMessage, submitNeedsYouDecision } from '../lib/composer-send';
import { ToolPermissionBar } from './ToolPermissionBar';

function relativeTime(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function workspaceName(path: string, workspaces: Workspace[]): string {
  return workspaces.find((w) => w.path === path)?.name
    || path.split('/').filter(Boolean).pop()
    || path;
}

function needsYouKindLabel(source: NeedsYouChat<Thread>['source']): string {
  switch (source) {
    case 'permission':
      return 'Permission';
    case 'reported':
      return 'Blocked';
    case 'plan':
      return 'Plan';
    case 'ask_user':
      return 'Question';
    case 'decision':
      return 'Decision';
  }
}

/** Checkout and chat, as two different names. A placeholder branch is named after the chat, so fall back to the folder or project. */
function needsYouPlace(
  thread: Thread,
  workspaces: Workspace[],
): { worktree: string; chat: string; project: string } {
  const anchor = worktreeAnchorLabel([thread]);
  const chat = threadDisplayTitle(thread);
  const project = workspaceName(thread.repoPath, workspaces);
  const nick = workspaceNameLabel(thread);
  let worktree = anchor.title;
  if (worktree === chat) {
    worktree = (nick && nick !== chat ? nick : null)
      || anchor.subtitle
      || (project && project !== chat ? project : worktree);
  }
  return { worktree, chat, project };
}

/** The question, permission, or plan, apart from which checkout and chat it belongs to. */
function needsYouSubject(row: NeedsYouChat<Thread>): string {
  const answer = row.answer;
  if (answer?.kind === 'ask') {
    if (answer.questions.length === 1) return answer.questions[0]?.question?.trim() || row.reason.trim();
    return row.reason.trim();
  }
  if (answer?.kind === 'permission') return answer.permission.title?.trim() || row.reason.trim();
  if (answer?.kind === 'plan') return row.reason.trim();
  if (answer?.kind === 'decision') return answer.decision.title.trim() || row.reason.trim();
  return row.reason.trim();
}

/** The stamped reason already says Acknowledge "Title" or Complete "Title". */
function decisionReasonEchoesTitle(reason: string, decision: AgentDecision): boolean {
  const text = reason.trim();
  const name = decision.title.trim();
  if (!text || !name) return false;
  const expected = decision.kind === 'schema' ? `Complete "${name}"` : `Acknowledge "${name}"`;
  return text === expected;
}

function reasonWorthShowing(title: string, reason: string): boolean {
  const text = reason.trim();
  const name = title.trim();
  if (!text) return false;
  if (text === name) return false;
  if (name && text === `Asked the user: ${name}`) return false;
  return true;
}

function questionHeading(reason: string, question: string, count: number): string {
  const text = question.trim();
  if (!text) return '';
  if (count === 1 && reason.includes(text)) return '';
  return text;
}

export function NeedsYouList({
  rows,
  workspaces,
  onOpenThread,
  onRefresh,
}: {
  rows: NeedsYouChat<Thread>[];
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  if (rows.length === 0) {
    return (
      <div className="board-body is-empty">
        <div className="chat-empty">
          <h3>Nothing needs you</h3>
          <p>Questions, plans, permissions, and decisions show up here. Answer them without opening the chat.</p>
        </div>
      </div>
    );
  }
  return (
    <div className="board-body needs-you">
      <div className="needs-you-list">
        {rows.map((row) => (
          <NeedsYouRow
            key={row.thread.id}
            row={row}
            workspaces={workspaces}
            onOpenThread={onOpenThread}
            onRefresh={onRefresh}
          />
        ))}
      </div>
    </div>
  );
}

function NeedsYouRow({
  row,
  workspaces,
  onOpenThread,
  onRefresh,
}: {
  row: NeedsYouChat<Thread>;
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const place = needsYouPlace(row.thread, workspaces);
  const worktreeName = place.worktree;
  const chatName = place.chat;
  const answer = row.answer;
  const subject = needsYouSubject(row);
  const showSubject = Boolean(subject) && subject !== chatName && subject !== worktreeName;
  const open = () => onOpenThread(row.thread.id);
  const showReason = reasonWorthShowing(showSubject ? subject : chatName, row.reason)
    && row.reason.trim() !== worktreeName
    && !(answer?.kind === 'decision' && decisionReasonEchoesTitle(row.reason, answer.decision));

  async function send(text: string) {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await sendNeedsYouMessage(row.thread.id, text);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function approve() {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await approveNeedsYouPlan(row.thread.id);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function submitDecision(fields?: Array<{ label: string; value: string }>) {
    if (busy || sent || row.answer?.kind !== 'decision') return;
    setBusy(true);
    setError('');
    try {
      await submitNeedsYouDecision(row.thread.id, row.answer.decision, fields);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const permissionDetail =
    answer?.kind === 'permission' && answer.permission.detail && answer.permission.detail !== row.reason
      ? answer.permission.detail
      : '';
  const permissionPath =
    answer?.kind === 'permission' && answer.permission.path && !row.reason.includes(answer.permission.path)
      ? answer.permission.path
      : '';

  return (
    <article className="board-card needs-you-card is-blocked">
      <div className="needs-you-kicker">
        <span className="needs-you-kind">{needsYouKindLabel(row.source)}</span>
        <span className="needs-you-sep" aria-hidden>·</span>
        <span>{relativeTime(row.at)}</span>
        <button type="button" className="needs-you-open" onClick={open}>
          Open
        </button>
      </div>
      <div className="needs-you-where">
        {place.project && place.project !== worktreeName && place.project !== chatName ? (
          <>
            <span className="needs-you-project">{place.project}</span>
            <span className="needs-you-sep" aria-hidden>·</span>
          </>
        ) : null}
        <span className="needs-you-worktree">{worktreeName}</span>
        {chatName !== worktreeName ? (
          <>
            <span className="needs-you-sep" aria-hidden>·</span>
            <span className="needs-you-chat">{chatName}</span>
          </>
        ) : null}
      </div>
      {showSubject ? (
        <button type="button" className="board-open needs-you-title" onClick={open}>
          {subject}
        </button>
      ) : null}
      {showReason ? <p className="needs-you-reason">{row.reason}</p> : null}
      {permissionDetail ? <p className="needs-you-detail">{permissionDetail}</p> : null}
      {permissionPath ? <p className="needs-you-detail">{permissionPath}</p> : null}
      {sent ? (
        <p className="needs-you-sent">Sent</p>
      ) : answer?.kind === 'permission' ? (
        <ToolPermissionBar
          prompt={answer.permission}
          compact
          onSettled={() => {
            setSent(true);
            onRefresh();
          }}
        />
      ) : answer?.kind === 'plan' ? (
        <div className="needs-you-actions">
          <button type="button" className="primary needs-you-approve" disabled={busy} onClick={() => void approve()}>
            Approve
          </button>
        </div>
      ) : answer?.kind === 'ask' ? (
        <NeedsYouAsk questions={answer.questions} reason={row.reason} busy={busy} onSend={(text) => void send(text)} />
      ) : answer?.kind === 'decision' ? (
        <NeedsYouDecision
          key={`${answer.decision.kind}:${answer.decision.id}`}
          decision={answer.decision}
          reason={row.reason}
          busy={busy}
          onSubmit={(fields) => void submitDecision(fields)}
        />
      ) : null}
      {error ? <p className="needs-you-error">{error}</p> : null}
    </article>
  );
}

function NeedsYouAsk({
  questions,
  reason,
  busy,
  onSend,
}: {
  questions: PlanQuestion[];
  reason: string;
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const singleTap =
    questions.length === 1 && !questions[0]?.multiSelect && (questions[0]?.options.length ?? 0) > 0;
  if (singleTap) {
    const question = questions[0]!;
    return (
      <div className="needs-you-choices">
        {question.options.map((option) => (
          <button
            key={option.label}
            type="button"
            className="needs-you-choice"
            disabled={busy}
            onClick={() => onSend(formatAskAnswer(questions, [{ questionIndex: 0, selected: [option.label] }]))}
          >
            <span className="needs-you-choice-label">{option.label}</span>
            {option.description ? <span className="needs-you-choice-desc">{option.description}</span> : null}
          </button>
        ))}
      </div>
    );
  }
  return <NeedsYouAskForm questions={questions} reason={reason} busy={busy} onSend={onSend} />;
}

function NeedsYouAskForm({
  questions,
  reason,
  busy,
  onSend,
}: {
  questions: PlanQuestion[];
  reason: string;
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [notes, setNotes] = useState<string[]>(() => questions.map(() => ''));

  function toggle(index: number, label: string, multi: boolean) {
    setPicked((prev) => {
      const next = prev.map((row) => [...row]);
      const current = new Set(next[index] ?? []);
      if (multi) {
        if (current.has(label)) current.delete(label);
        else current.add(label);
      } else {
        current.clear();
        current.add(label);
      }
      next[index] = [...current];
      return next;
    });
  }

  const ready = questions.every((question, index) => {
    if ((picked[index]?.length ?? 0) > 0) return true;
    if (question.options.length === 0 && notes[index]?.trim()) return true;
    return false;
  });

  function submit() {
    if (!ready || busy) return;
    const answers: PlanQuestionAnswer[] = questions.map((question, index) => ({
      questionIndex: index,
      selected: picked[index] ?? [],
      other: question.options.length === 0 ? notes[index]?.trim() || undefined : undefined,
    }));
    onSend(formatAskAnswer(questions, answers));
  }

  return (
    <div className="needs-you-actions">
      {questions.map((question, index) => {
        const heading = questionHeading(reason, question.question, questions.length);
        return (
          <div key={question.question} className="needs-you-question">
            {question.header ? <div className="needs-you-question-header">{question.header}</div> : null}
            {heading ? <p className="needs-you-question-text">{heading}</p> : null}
            {question.options.length > 0 ? (
              <div className="needs-you-choices">
                {question.options.map((option) => {
                  const selected = picked[index]?.includes(option.label) ?? false;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={`needs-you-choice${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggle(index, option.label, Boolean(question.multiSelect))}
                    >
                      <span className="needs-you-choice-label">{option.label}</span>
                      {option.description ? (
                        <span className="needs-you-choice-desc">{option.description}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                className="needs-you-note"
                value={notes[index] ?? ''}
                disabled={busy}
                placeholder="Your answer"
                aria-label={question.question || 'Your answer'}
                onChange={(e) => {
                  const value = e.target.value;
                  setNotes((prev) => {
                    const next = [...prev];
                    next[index] = value;
                    return next;
                  });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      <button type="button" className="primary needs-you-approve" disabled={busy || !ready} onClick={submit}>
        Answer
      </button>
    </div>
  );
}

function formatAskAnswer(questions: PlanQuestion[], answers: PlanQuestionAnswer[]): string {
  return formatPlanQuestionAnswers(questions, answers);
}

function decisionFields(decision: AgentDecision): NonNullable<AgentDecision['fields']> {
  return (decision.fields ?? []).filter((field) => field.name.trim() && field.label.trim());
}

function decisionSummary(reason: string, decision: AgentDecision): string {
  const text = decision.summary?.replace(/\s+/g, ' ').trim() ?? '';
  if (!text) return '';
  if (text === decision.title.trim()) return '';
  if (reason.includes(text)) return '';
  return text;
}

function fieldDomId(decisionId: string, name: string): string {
  return `needs-you-field-${`${decisionId}-${name}`.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

function NeedsYouDecision({
  decision,
  reason,
  busy,
  onSubmit,
}: {
  decision: AgentDecision;
  reason: string;
  busy: boolean;
  onSubmit: (fields?: Array<{ label: string; value: string }>) => void;
}) {
  const fields = decision.kind === 'schema' ? decisionFields(decision) : [];
  const [values, setValues] = useState<Record<string, string>>(() => {
    const next: Record<string, string> = {};
    for (const field of fields) next[field.name] = field.value ?? '';
    return next;
  });
  const summary = decisionSummary(reason, decision);
  const omitted = (decision.omitted ?? []).map((label) => label.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const omittedShown = omitted.slice(0, 12);
  const omittedRest = omitted.length - omittedShown.length;
  const ready = fields.every((field) => !field.required || (values[field.name] ?? '').trim());
  const label = decision.kind === 'artifact' ? 'Acknowledge' : 'Submit';

  function setValue(name: string, next: string) {
    setValues((prev) => ({ ...prev, [name]: next }));
  }

  function submit() {
    if (!ready || busy) return;
    if (fields.length === 0) {
      onSubmit();
      return;
    }
    onSubmit(fields.map((field) => ({ label: field.label, value: values[field.name] ?? '' })));
  }

  return (
    <div className="needs-you-actions">
      {summary ? <p className="needs-you-detail">{summary}</p> : null}
      {fields.map((field) => {
        const current = values[field.name] ?? '';
        const inputId = fieldDomId(decision.id, field.name);
        const choice = Boolean(field.options?.length) || field.type === 'boolean';
        return (
          <div key={field.name} className="needs-you-question">
            <label className="needs-you-choice-label" htmlFor={choice ? undefined : inputId}>
              {field.label}
              {field.required ? <span className="needs-you-choice-desc"> Required</span> : null}
            </label>
            {field.options?.length ? (
              <div className="needs-you-choices" role="group" aria-label={field.label}>
                {field.options.map((option) => {
                  const selected = current === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      className={`needs-you-choice${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setValue(field.name, option)}
                    >
                      <span className="needs-you-choice-label">{option}</span>
                    </button>
                  );
                })}
              </div>
            ) : field.type === 'boolean' ? (
              <div className="needs-you-decisions" role="group" aria-label={field.label}>
                {(
                  [
                    ['true', 'Yes'],
                    ['false', 'No'],
                  ] as const
                ).map(([value, name]) => {
                  const selected = current === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`needs-you-decision${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setValue(field.name, value)}
                    >
                      {name}
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                id={inputId}
                className="needs-you-note"
                value={current}
                disabled={busy}
                placeholder={field.required ? 'Required' : ''}
                aria-label={field.label}
                inputMode={field.type === 'number' || field.type === 'integer' ? 'numeric' : 'text'}
                autoComplete="off"
                onChange={(e) => setValue(field.name, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      {omittedShown.length ? (
        <p className="needs-you-detail">
          Not shown here: {omittedShown.join(', ')}
          {omittedRest > 0 ? ` and ${omittedRest} more` : ''}.
        </p>
      ) : null}
      <button type="button" className="primary needs-you-approve" disabled={busy || !ready} onClick={submit}>
        {label}
      </button>
    </div>
  );
}
