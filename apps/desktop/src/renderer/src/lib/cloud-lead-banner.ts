import type { MacCloudStatus } from '@sideboard-ai/core';
import type { CloudGlyph } from '@sideboard/cloud-glyphs';

export type CloudLeadView = MacCloudStatus['lead'][number];

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const bare = (text: string) => text.replace(/\.+$/, '');

/**
 * What the icon by the composer says about who leads its checkout, and which of
 * its two actions it offers (docs/system/self-hosted-cloud.md §25.3, F11).
 * They are opposites, so they show together only when bringing the work back
 * failed: `stopCloud` fetches the cloud's work; `continueHere` goes on without
 * it. A cloud that is merely out of reach gets neither.
 *
 * `icon` tells the states apart, `label` names one, and `text` is its sentence.
 * `needsYou` is work or a failure for the person to deal with, not merely a
 * button they may press. A paused queued turn offers `continueHere` at once:
 * the wait has no end the Mac can see. No time is given for one held by the
 * hourly create limit: others ahead, or the running limit, can hold it past the
 * hour.
 */
export type CloudLeadBanner = { text: string; stopCloud: boolean; continueHere: boolean; icon: CloudGlyph; label: string; needsYou: boolean };

export function cloudLeadBanner(view: CloudLeadView): CloudLeadBanner {
  // Started there: there was no takeover to speak of, and nothing to press.
  if (view.born) return { text: `${bare(view.note ?? 'This was started in your cloud')}.`, stopCloud: false, continueHere: false, icon: 'born', label: 'Started in your cloud, not back yet', needsYou: true };
  const why = view.why ? bare(view.why) : null;
  // What ends a queued wait. A slot freeing does nothing for one the hourly create limit holds.
  const once = view.hourly ? 'once its limits allow' : 'once a slot frees up';
  if (view.state === 'uncovered' && !view.failed) {
    const text = view.queued
      ? `Queued for cloud takeover: ${why}. If this Mac drops, your cloud continues this ${once}.`
      : `No cloud takeover: ${why}.`;
    return { text, stopCloud: false, continueHere: false, icon: view.queued ? 'queued' : 'off', label: view.queued ? 'Queued for cloud takeover' : 'No cloud takeover', needsYou: false };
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
    ...stateMark(view, inLine),
  };
}

function stateMark(view: CloudLeadView, inLine: boolean): Pick<CloudLeadBanner, 'icon' | 'label' | 'needsYou'> {
  const mark = (icon: CloudGlyph, label: string, needsYou = false) => ({ icon, label, needsYou });
  if (view.pending) return mark('held', 'Work from your cloud is held back', true);
  if (view.stuck) return mark('stuck', 'Bringing your cloud’s work back failed', true);
  switch (view.state) {
    case 'paused':
      return mark('paused', view.starting ? 'Paused: your cloud is taking this over' : inLine ? 'Paused: queued for your cloud' : 'Paused: can’t reach your cloud');
    case 'cloud':
      return mark('cloud', 'Your cloud took this over');
    case 'unconfirmed':
      return mark('waiting', 'Waiting to hear from your cloud');
    case 'uncovered':
      return mark('problem', 'Your cloud couldn’t continue this');
    case 'returned':
      return mark('returned', 'Back from your cloud', true);
    case 'kept':
      return mark('kept', 'Working here without your cloud');
  }
}
