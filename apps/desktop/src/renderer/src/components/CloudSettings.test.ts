import { describe, expect, it } from 'vitest';
import { cloudHealth, cloudPhoneText } from './CloudSettings';

// Settings → Cloud's Health row (review of #626, 7): after `init` alone nothing asks for an approval.
describe('Settings → Cloud health', () => {
  const st = (view: { kind: string }, online = false) => ({ online, hold: false, view }) as never;

  it('shows the deploy command until an approval is actually pending', () => {
    expect(cloudHealth({ approved: false, code: null }, null)).toBe('Not deployed. Run sideboard cloud deploy --workspaces in a terminal');
    expect(cloudHealth({ approved: false, code: null }, st({ kind: 'none' }))).toBe('Not deployed. Run sideboard cloud deploy --workspaces in a terminal');
    expect(cloudHealth({ approved: false, code: 'ABCD' }, st({ kind: 'none' }))).toBe('Deployed; waiting for your cloud host to reach the relay');
    expect(cloudHealth({ approved: false, code: 'ABCD' }, st({ kind: 'approve' }))).toBe('Waiting for your approval in Needs you');
    expect(cloudHealth({ approved: false, code: 'ABCD' }, st({ kind: 'mismatch' }))).toMatch(/did not match/);
    expect(cloudHealth({ approved: true, code: 'ABCD' }, st({ kind: 'none' }, true))).toBe('Online');
    expect(cloudHealth({ approved: true, code: 'ABCD' }, null)).toBe('Offline');
  });
});

describe('Settings → Cloud phone (C8)', () => {
  const mac = { owner: true, removed: false };

  it('offers to add a phone until one is on the list, and again once it is removed', () => {
    expect(cloudPhoneText([])).toMatch(/^Add your phone now, while this Mac is on\./);
    expect(cloudPhoneText([mac, { owner: false, removed: true }])).toMatch(/^Add your phone now/);
    expect(cloudPhoneText([mac, { owner: false, removed: false }])).toMatch(/^Your phone is added/);
  });
});
