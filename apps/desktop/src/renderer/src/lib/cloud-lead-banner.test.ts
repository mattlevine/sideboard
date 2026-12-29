import { describe, expect, it } from 'vitest';
import { cloudLeadBanner, type CloudLeadView } from './cloud-lead-banner';

const view = (more: Partial<CloudLeadView> & Pick<CloudLeadView, 'state'>): CloudLeadView => ({ path: '/w', at: null, ...more });

describe('the cloud takeover icon', () => {
  it('gives each state its own glyph, and marks only work and failures as needing the person', () => {
    const marks = (
      [
        { state: 'paused' },
        { state: 'cloud' },
        { state: 'unconfirmed' },
        { state: 'uncovered', why: 'no room', failed: true },
        { state: 'returned' },
        { state: 'kept' },
        { state: 'cloud', born: true, pending: true },
        { state: 'cloud', stuck: true },
        { state: 'cloud', pending: true, release: true },
        { state: 'uncovered', why: 'no sign-in' },
        { state: 'uncovered', why: 'full', queued: true },
      ] as const
    ).map((more) => cloudLeadBanner(view(more)));
    expect(new Set(marks.map((m) => m.icon)).size).toBe(marks.length);
    expect(marks.filter((m) => m.needsYou).map((m) => m.icon)).toEqual(['returned', 'born', 'stuck', 'held']);
  });

  it('says the work comes back on its own while the cloud works, with one button', () => {
    expect(cloudLeadBanner(view({ state: 'cloud' }))).toEqual({
      text: 'Your cloud took this over. Nothing of it runs on this Mac. It comes back on its own when done.',
      stopCloud: true,
      continueHere: false,
      icon: 'cloud',
      label: 'Your cloud took this over',
      needsYou: false,
    });
  });

  it('offers to go on without the cloud’s work once bringing it back failed', () => {
    expect(cloudLeadBanner(view({ state: 'cloud', stuck: true, note: 'your cloud workspace did not start' }))).toEqual({
      text: 'Your cloud took this over. Nothing of it runs on this Mac. Bringing it back didn’t work: your cloud workspace did not start.',
      stopCloud: true,
      continueHere: true,
      icon: 'stuck',
      label: 'Bringing your cloud’s work back failed',
      needsYou: true,
    });
  });

  it('offers it while the cloud has the lead and has not started', () => {
    expect(cloudLeadBanner(view({ state: 'paused', starting: true }))).toMatchObject({ stopCloud: false, continueHere: true });
  });

  it('offers no button while the cloud is only out of reach, and says how to go on', () => {
    for (const more of [{ state: 'paused' }, { state: 'paused', why: 'no sign-in' }, { state: 'unconfirmed' }] as const) {
      const banner = cloudLeadBanner(view(more));
      expect(banner).toMatchObject({ stopCloud: false, continueHere: false });
      expect(banner.text).toContain('If it stays out of reach, send a message to go on here.');
    }
    expect(cloudLeadBanner(view({ state: 'paused', starting: true })).text).not.toContain('send a message');
  });

  it('does not say a chat started in the cloud was taken over', () => {
    const note = 'This was started in your cloud and has not come back to this Mac yet: no space left on device';
    expect(cloudLeadBanner(view({ state: 'cloud', pending: true, born: true, note }))).toEqual({ text: `${note}.`, stopCloud: false, continueHere: false, icon: 'born', label: 'Started in your cloud, not back yet', needsYou: true });
  });

  it('has neither once the work waits on a release, or is back', () => {
    for (const more of [{ state: 'cloud', pending: true }, { state: 'returned' }, { state: 'kept' }, { state: 'uncovered', why: 'no sign-in' }] as const) {
      expect(cloudLeadBanner(view(more))).toMatchObject({ stopCloud: false, continueHere: false });
    }
  });

  it('has no banner for a turn running here, only an icon that carries the reason', () => {
    const why = 'sign in to Claude for your cloud (Settings → Cloud)';
    expect(cloudLeadBanner(view({ state: 'uncovered', why }))).toMatchObject({ icon: 'off', text: `No cloud takeover: ${why}.` });
    const full = '3 cloud workspaces are already running';
    const queued = cloudLeadBanner(view({ state: 'uncovered', why: full, queued: true }));
    expect(queued).toMatchObject({ icon: 'queued', stopCloud: false, continueHere: false });
    expect(queued.text).toBe(`Queued for cloud takeover: ${full}. If this Mac drops, your cloud continues this once a slot frees up.`);
  });

  it('shows a takeover that failed as a problem, with nothing to press', () => {
    const failed = cloudLeadBanner(view({ state: 'uncovered', why: 'your cloud workspace did not start', failed: true }));
    expect(failed).toMatchObject({ icon: 'problem', needsYou: false, stopCloud: false, continueHere: false });
    expect(failed.text).toBe('Your cloud couldn’t continue this: your cloud workspace did not start. It is still with this Mac.');
  });

  it('lets a paused turn that is queued go on here at once', () => {
    const banner = cloudLeadBanner(view({ state: 'paused', why: '3 cloud workspaces are already running', queued: true }));
    expect(banner).toMatchObject({ continueHere: true, stopCloud: false });
    expect(banner.text).toContain('This was queued there (3 cloud workspaces are already running)');
    expect(banner.text).toContain('You can also go on here now.');
  });

  it('names the hourly limit for one queued on it, and says nothing of the cloud being full', () => {
    const why = '6 cloud workspaces were created in the last hour';
    const running = cloudLeadBanner(view({ state: 'uncovered', why, queued: true, hourly: true }));
    expect(running).toMatchObject({ icon: 'queued', continueHere: false });
    expect(running.text).toBe(`Queued for cloud takeover: ${why}. If this Mac drops, your cloud continues this once its limits allow.`);
    const paused = cloudLeadBanner(view({ state: 'paused', why, queued: true, hourly: true }));
    expect(paused).toMatchObject({ continueHere: true, stopCloud: false });
    expect(paused.text).toContain(`This was queued there (${why}), so your cloud continues it once its limits allow.`);
    expect(running.text + paused.text).not.toMatch(/full|slot|already running/);
  });
});
