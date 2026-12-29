/**
 * Small stroke icons for chrome buttons. One size (16 viewBox, 1.4 stroke,
 * round caps) so sidebar and toolbar icons read as one set. Prefer these to
 * CSS-drawn glyphs for new chrome.
 */
import type { ReactNode } from 'react';

function StrokeIcon({ size = 14, children }: { size?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Three narrowing lines: filter / search within a list. */
export function FilterIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M2.5 4h11M4.5 8h7M6.5 12h3" />
    </StrokeIcon>
  );
}

/** Two sliders: view options (show / sort). */
export function ViewOptionsIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M2.5 5h6.4M12.1 5h1.4M2.5 11h1.4M7.1 11h6.4" />
      <circle cx="10.5" cy="5" r="1.6" />
      <circle cx="5.5" cy="11" r="1.6" />
    </StrokeIcon>
  );
}

export function PlusIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M8 3v10M3 8h10" />
    </StrokeIcon>
  );
}

const CLOUD = 'M4.6 12.5h6.8a2.8 2.8 0 0 0 .5-5.55 4 4 0 0 0-7.8 0A2.8 2.8 0 0 0 4.6 12.5z';

/** A cloud struck through: the cloud will not take this turn over. */
export function CloudOffIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d={CLOUD} />
      <path d="M2.5 2.5l11 11" />
    </StrokeIcon>
  );
}

/** A cloud with clock hands: queued for cloud takeover. */
export function CloudQueuedIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d={CLOUD} />
      <path d="M8 6.6v2.8h2" />
    </StrokeIcon>
  );
}

/** Model / agent chip in the composer. SVG, not a text glyph: ✦ and ▦ fell back to a
 *  filled square that read as a second Stop button. */
export function ModelChipIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2.5c.5 4.6 2.9 7 9.5 9.5-6.6 2.5-9 4.9-9.5 9.5-.5-4.6-2.9-7-9.5-9.5 6.6-2.5 9-4.9 9.5-9.5z" />
    </svg>
  );
}

/** File tree folder; `open` tips the front panel. */
export function FolderIcon({ size, open = false }: { size?: number; open?: boolean }) {
  return (
    <StrokeIcon size={size}>
      {open ? (
        <path d="M2 12.5V4a1 1 0 0 1 1-1h3l1.5 1.5H12a1 1 0 0 1 1 1V7M2 12.5l1.8-4.6A1 1 0 0 1 4.7 7.2h9a.6.6 0 0 1 .56.82L12.6 12a.8.8 0 0 1-.74.5H2z" />
      ) : (
        <path d="M2 4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" />
      )}
    </StrokeIcon>
  );
}

/** File tree file: a page with a folded corner. */
export function FileIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M4 2h5l3 3v8.5a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5z" />
      <path d="M9 2v3h3" />
    </StrokeIcon>
  );
}

/** Square with a pen: start something new (Create). */
export function ComposeIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M7.5 2.75H4A1.25 1.25 0 0 0 2.75 4v8A1.25 1.25 0 0 0 4 13.25h8A1.25 1.25 0 0 0 13.25 12V8.5" />
      <path d="M11.6 2.4a1.27 1.27 0 0 1 1.8 1.8L8.2 9.4 6 10l.6-2.2z" />
    </StrokeIcon>
  );
}

export function RefreshIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M13 8a5 5 0 1 1-1.46-3.54" />
      <path d="M13 2.75V5.5h-2.75" />
    </StrokeIcon>
  );
}

/** One node feeding three: orchestration (a coordinator and its agents). */
export function OrchestrationIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <circle cx="8" cy="3.75" r="1.75" />
      <circle cx="3.25" cy="12.25" r="1.5" />
      <circle cx="8" cy="12.25" r="1.5" />
      <circle cx="12.75" cy="12.25" r="1.5" />
      <path d="M8 5.5v5.25M7 5.2 3.9 10.8M9 5.2l3.1 5.6" />
    </StrokeIcon>
  );
}

/** Org chart: one box over two, joined. */
export function OrgChartIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <rect x="5.5" y="2" width="5" height="3.5" rx="0.8" />
      <rect x="1.5" y="10.5" width="5" height="3.5" rx="0.8" />
      <rect x="9.5" y="10.5" width="5" height="3.5" rx="0.8" />
      <path d="M8 5.5v2.5M4 10.5V8h8v2.5" />
    </StrokeIcon>
  );
}

/** Tray with an incoming slot: things waiting on you. */
export function NeedsYouIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M2.5 9.5 4.2 3.5h7.6l1.7 6v3h-11z" />
      <path d="M2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2" />
    </StrokeIcon>
  );
}

/** Arrow left: back to the previous chat. */
export function BackIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M13 8H3.5M7.5 4 3.5 8l4 4" />
    </StrokeIcon>
  );
}

/** Arrow right: forward to the next chat. */
export function ForwardIcon({ size }: { size?: number }) {
  return (
    <StrokeIcon size={size}>
      <path d="M3 8h9.5M8.5 4l4 4-4 4" />
    </StrokeIcon>
  );
}
