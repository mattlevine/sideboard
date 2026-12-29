/**
 * The cloud states shown as icons, on the Mac and the phone alike
 * (docs/system/self-hosted-cloud.md §25.3). Paths on a 16x16 grid, stroked.
 * No imports: the desktop renderer and the phone bundle this file as it is.
 */

export const CLOUD_PATH = 'M4.6 12.5h6.8a2.8 2.8 0 0 0 .5-5.55 4 4 0 0 0-7.8 0A2.8 2.8 0 0 0 4.6 12.5z';

/** Drawn inside, or over, the cloud. */
export const CLOUD_GLYPHS = {
  /** The cloud will not take this turn over, or is out of reach: struck through. */
  off: 'M2.5 2.5l11 11',
  /** Queued for cloud takeover: clock hands. */
  queued: 'M8 6.6v2.8h2',
  /** Paused, or stopped. */
  paused: 'M6.7 7.3v3M9.3 7.3v3',
  /** Your cloud has it: the cloud is filled. */
  cloud: '',
  /** Waiting on the cloud, or on a copy. */
  waiting: 'M5.6 9.4h.01M8 9.4h.01M10.4 9.4h.01',
  /** Something did not work. */
  problem: 'M8 6.6v2.6M8 10.8h.01',
  /** Back from the cloud, or back on the Mac. */
  returned: 'M6 9.2l1.5 1.5 2.7-2.8',
  /** Work from the cloud, held until released. */
  held: 'M8 6.6v4.1M6.3 9L8 10.7 9.7 9',
  /** The cloud's work could not be brought back. */
  stuck: 'M6.5 7.6l3 3M9.5 7.6l-3 3',
  /** Started in the cloud, not on the Mac yet. */
  born: 'M8 7v4M6 9h4',
  /** Working without the cloud, or from a saved copy: the cloud is dashed. */
  kept: '',
  /** A message not yet in the cloud. */
  unsent: 'M8 10.7V6.6M6.3 8.3L8 6.6l1.7 1.7',
  /** A spend limit. */
  spend: 'M9.3 7.9c-.3-.5-.8-.7-1.3-.7-.7 0-1.3.4-1.3 1 0 1.3 2.6.7 2.6 2 0 .6-.6 1-1.3 1-.6 0-1.1-.3-1.4-.7M8 6.4v.8M8 11.2v.6',
} as const;

export type CloudGlyph = keyof typeof CLOUD_GLYPHS;

/** The dash of the `kept` cloud. */
export const CLOUD_KEPT_DASH = '2 2.1';
