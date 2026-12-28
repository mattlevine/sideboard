import { useEffect, useRef, useState } from 'react';
import { startCloudChat } from './phone-cloud';
import { phoneAwayBlocked, phoneAwayCreate, phoneCreateAway, phoneCreateRow, type CreateBody, type CreateTarget, type CreateView } from './phone-create-away';

/** Longer than a Mac takes to make a workspace. */
const MAC_ANSWER_MS = 2 * 60_000;
const LOST = 'Your Mac did not answer. Look in the list before you start it again.';

/**
 * The + that spins while the Mac makes something. It stops with an answer, when
 * the link to the Mac is lost (`lost`), and after two minutes of nothing: a row
 * never spins for good.
 */
export function usePendingAdd(report: (message: string) => void) {
  const [pending, setPending] = useState<string | null>(null);
  const now = useRef(pending);
  now.current = pending;
  const say = useRef(report);
  say.current = report;
  const lost = useRef(() => {
    if (!now.current) return;
    now.current = null;
    setPending(null);
    say.current(LOST);
  }).current;
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(lost, MAC_ANSWER_MS);
    return () => clearTimeout(timer);
  }, [pending, lost]);
  return [pending, setPending, lost] as const;
}

/**
 * The create sheet when this phone is not on a Mac (phone-create-away.ts): what
 * it offers, and Start going to the cloud host.
 */
export function usePhoneCreateAway<M extends CreateTarget>(input: {
  mode: M | null;
  view: CreateView;
  relayUrl: string;
  sessionTokens: string[];
  /** The Mac's PR, branch and issue lists have arrived. */
  hasSources: boolean;
  requestSources: (repoPath: string) => void;
  listening: boolean;
  /** Stop recording and drop it. */
  stopDictating: () => void;
  close: () => void;
  report: (message: string) => void;
}) {
  const { view } = input;
  const row = input.mode ? phoneCreateRow(input.mode, view.projects) : undefined;
  // Opened with the Mac off, the sheet has no folder: the Mac's live row brings it.
  const mode = input.mode?.kind === 'project' && row?.path ? { ...input.mode, repoPath: row.path } : input.mode;
  const away = mode ? phoneCreateAway(mode, view) : undefined;
  const [notice, setNotice] = useState<string | null>(null);
  const shownFor = input.mode;
  useEffect(() => setNotice(null), [shownFor, away]);
  // The Mac went while dictating: the mic is hidden now, and the words are the Mac's to write down.
  useEffect(() => {
    if (away && input.listening) input.stopDictating();
  }, [away, input.listening]);
  // The Mac came back under an open sheet: its lists can be asked for now.
  const repoPath = !away && mode?.kind === 'project' && !input.hasSources ? mode.repoPath : '';
  useEffect(() => {
    if (repoPath) input.requestSources(repoPath);
  }, [repoPath]);

  return {
    /** The sheet's mode, with the Mac's folder for the project once it is known. */
    mode,
    sheet: { away: away !== undefined, notice: notice ?? (mode && away ? phoneAwayBlocked(mode, away) : null) },
    /** True when this took the Start: false leaves it to the Mac. */
    submit(body: CreateBody): boolean {
      if (!mode || !away) return false;
      const made = phoneAwayCreate(mode, away, view.projects, body);
      if ('refuse' in made) {
        setNotice(made.refuse);
        return true;
      }
      input.close();
      // Saved before it is sent; its row then says what became of it.
      void startCloudChat(input.relayUrl, input.sessionTokens, made.input).catch((err: unknown) => input.report(err instanceof Error ? err.message : String(err)));
      return true;
    },
  };
}
