import type { MacCloudStatus } from '@sideboard-ai/core';

export type CloudLeadView = MacCloudStatus['lead'][number];

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const bare = (text: string) => text.replace(/\.+$/, '');

/**
 * What the banner over a chat says about who leads its checkout, and which of
 * its two actions it offers (docs/system/self-hosted-cloud.md §25.3, F11).
 * They are opposites, so they show together only when bringing the work back
 * failed: `stopCloud` fetches the cloud's work; `continueHere` goes on without
 * it. A cloud that is merely out of reach gets neither.
 *
 * A turn running here as usual, with nothing for the person to do, gets no
 * banner: `icon` says which small icon stands for it, and `text` is its
 * tooltip. A paused queued turn offers `continueHere` at once: the wait has no
 * end the Mac can see. No time is given for one held by the hourly create limit:
 * others ahead, or the running limit, can hold it past the hour.
 */
export function cloudLeadBanner(view: CloudLeadView): { text: string; stopCloud: boolean; continueHere: boolean; icon?: 'off' | 'queued' } {
  // Started there: there was no takeover to speak of, and nothing to press.
  if (view.born) return { text: `${bare(view.note ?? 'This was started in your cloud')}.`, stopCloud: false, continueHere: false };
  const why = view.why ? bare(view.why) : null;
  // What ends a queued wait. A slot freeing does nothing for one the hourly create limit holds.
  const once = view.hourly ? 'once its limits allow' : 'once a slot frees up';
  if (view.state === 'uncovered' && !view.failed) {
    const text = view.queued
      ? `Queued for cloud takeover: ${why}. If this Mac drops, your cloud continues this ${once}.`
      : `No cloud takeover: ${why}.`;
    return { text, stopCloud: false, continueHere: false, icon: view.queued ? 'queued' : 'off' };
  }
  // As of the last word from the cloud: a Mac that cannot reach it does not know whether a slot has freed since.
  const inLine = view.state === 'paused' && !view.starting && view.queued === true;
  const note = view.note ? ` ${view.note.charAt(0).toUpperCase()}${view.note.slice(1)}` : '';
  const paths = view.paths?.length ? ` (${view.paths.join(', ')})` : '';
  // No button here: a message typed while the cloud is out of reach is what goes on without it.
  const wayOn = ' If it stays out of reach, send a message to go on here.';
  const text =
    view.state === 'paused' && view.starting
      ? `Paused: your cloud is taking this over and hasn’t started it yet${why ? ` (${why})` : ''}. If it can’t, it goes on here.`
      : inLine
        ? `Paused: this Mac can’t reach your cloud. This was queued there (${why}), so your cloud continues it ${once}. You can also go on here now.`
      : view.state === 'paused'
        ? `Paused: this Mac can’t reach your cloud.${why ? ` Your cloud can’t continue it yet: ${why}.` : view.at ? ` From ${clock(view.at)} your cloud may continue it.` : ''}${wayOn}`
        : view.state === 'cloud'
          ? `Your cloud took this over${view.at ? ` at ${clock(view.at)}` : ''}. Nothing of it runs on this Mac.${why ? ` It isn’t running there yet: ${why}.` : view.stuck || view.pending ? '' : ' It comes back on its own when done.'}`
          : view.state === 'unconfirmed'
            ? `Waiting to hear from your cloud before anything runs here.${wayOn}`
            : view.state === 'uncovered'
              ? `Your cloud couldn’t continue this: ${why}. It is still with this Mac.`
              : view.state === 'returned'
                ? 'Back from your cloud.'
                : 'Working here without your cloud. If it continued this, both histories are kept.';
  return {
    text: `${text}${view.stuck && view.note ? ` Bringing it back didn’t work: ${bare(view.note)}.` : note}${paths}`,
    stopCloud: view.state === 'cloud' && !view.pending,
    continueHere: Boolean(view.stuck || (view.state === 'paused' && view.starting) || inLine),
  };
}
