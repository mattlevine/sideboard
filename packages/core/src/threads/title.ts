/**
 * Short labels from free text: a workspace or chat named for its first prompt,
 * and orchestration goals. Workspace UI titles follow Conductor, with that
 * purpose title filling in while the branch is still a soccer-team placeholder
 * (see worktree-labels). A ticket or PR workspace is named for that item
 * instead (`workspaceTitleForSource`).
 */

/** `# Heading`, `**bold**`, `` `code` `` and `> quote` markup off a line. */
function plainLine(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A leading capitalized one-word label (`Goal:`, `**Goal.**`, `Brief:`, `Task —`) says
 * what kind of text follows, not what the work is. A lowercase Conventional
 * Commits type (`feat:`) is part of a title and stays.
 */
const LEADING_LABEL = /^[A-Z][A-Za-z]{1,19}\s*(?::|\.(?=\s|$)|\s[—–-](?=\s|$))\s*/;

/** An explicit `Goal:` / `**Goal.**` line anywhere in the prompt names the work best. */
function goalLine(prompt: string): string {
  for (const raw of prompt.split(/\n/)) {
    const m = /^goals?\s*(?::|\.(?=\s)|\s[—–-]\s)\s*(.+)$/i.exec(plainLine(raw));
    const goal = m?.[1]?.trim() ?? '';
    if (goal.split(/\s+/).length >= 2) return goal;
  }
  return '';
}

/**
 * First line with substance: not blank, not a rule, and not only a label. A
 * one-word line ("Brief:", "## Goal") names what follows; it is the title only
 * when nothing follows it.
 */
function purposeLine(prompt: string): string {
  const goal = goalLine(prompt);
  if (goal) return goal;
  let oneWord = '';
  for (const raw of prompt.split(/\n/)) {
    const line = plainLine(raw);
    if (!line || /^[-=_*]{3,}$/.test(line) || isBriefBoilerplateTitle(line)) continue;
    const unlabeled = line.replace(LEADING_LABEL, '').trim();
    const words = (unlabeled || line).split(/\s+/).length;
    if (!unlabeled || (words < 2 && unlabeled === line.replace(/[:.]$/, ''))) {
      oneWord ||= line;
      continue;
    }
    return words >= 2 ? unlabeled : line;
  }
  return oneWord;
}

export function titleFromPrompt(prompt: string, max = 60): string {
  let t = purposeLine(prompt.trim());
  if (!t) return '';

  const sentence = t.match(/^(.+?[.!?])(\s|$)/);
  if (sentence?.[1] && sentence[1].length >= 12 && sentence[1].length <= max + 20) {
    t = sentence[1];
  }
  t = t.replace(/[.?!]+$/g, '').trim();

  const chatter =
    /^(hey[,!]?\s+|hi[,!]?\s+|hello[,!]?\s+|please\s+|can you\s+|could you\s+|would you\s+|i want (you )?to\s+|i need (you )?to\s+)/i;
  for (let i = 0; i < 4 && chatter.test(t); i++) {
    t = t.replace(chatter, '');
  }

  if (!t) return '';
  t = t.charAt(0).toUpperCase() + t.slice(1);

  if (t.length <= max) return t;

  const sliced = t.slice(0, max - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace > Math.floor(max * 0.4) ? sliced.slice(0, lastSpace) : sliced;
  return `${base.trimEnd()}…`;
}

/**
 * The ticket key as people write it: `ENG-12`, `#44` (GitHub number or `#44`),
 * or null for a uuid or a URL without a number.
 */
export function ticketKey(sourceRef: string): string | null {
  const raw = sourceRef.trim();
  const keyed = raw.match(/\b([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})\b/);
  if (keyed && !/^[0-9a-f]{8}-/i.test(raw)) return keyed[1]!.toUpperCase();
  const issueUrl = raw.match(/\/issues\/(\d{1,8})\b/);
  if (issueUrl) return `#${issueUrl[1]}`;
  const num = raw.match(/^(?:#|gh-)?(\d{1,8})$/i);
  if (num) return `#${num[1]}`;
  return null;
}

/**
 * Name for a workspace started from a ticket: its key and title (`ENG-12 Fix
 * login redirect`). A title that already leads with the key is kept. With no
 * title, the key alone; with neither, null.
 */
export function ticketWorkspaceTitle(sourceRef: string, title?: string | null): string | null {
  const key = ticketKey(sourceRef);
  const name = title?.trim().replace(/\s+/g, ' ') ?? '';
  if (!name) return key;
  if (!key) return name;
  const bare = key.replace(/^#/, '');
  const leads = new RegExp(`^#?${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return leads.test(name) ? name : `${key} ${name}`;
}

/**
 * True for the old brief opener ("Save this message unchanged to
 * .context/brief.md") that orchestrators were told to lead every brief with.
 * Sideboard writes the brief itself now, so a title like that names nothing;
 * existing workspaces with one fall back to their branch or nickname.
 */
export function isBriefBoilerplateTitle(title: string | null | undefined): boolean {
  const t = (title ?? '').trim().replace(/[`*]/g, '');
  const opener = /^(?:brief\s*[:—–-]\s*)?save\b/i;
  return (
    opener.test(t) &&
    (/^(?:brief\s*[:—–-]\s*)?save (?:this|the) (?:message|brief)\b.{0,40}\bunchanged\b/i.test(t) ||
      /\.context\/brief\.md/i.test(t))
  );
}
