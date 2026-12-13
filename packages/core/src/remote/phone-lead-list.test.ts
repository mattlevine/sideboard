import { describe, expect, it } from 'vitest';
import { phoneChatTitle, phoneLeadFirst, phoneNoLeadYet, phoneUpsertOrchestration } from '../../../../apps/mobile/phone-lead.ts';
import { filterPhoneOrchestration } from '../../../../apps/mobile/sidebar-filter.ts';

const row = (id: string, extra: Partial<{ lead: boolean; role: string; reportsTo: string; title: string }> = {}) => ({
  id,
  title: extra.title ?? id,
  ...extra,
});

describe('phone Lead list (apps/mobile)', () => {
  it('labels the Lead "Lead" whatever its chat title is', () => {
    expect(phoneChatTitle({ title: 'Untitled', lead: true })).toBe('Lead');
    expect(phoneChatTitle({ title: 'Release' })).toBe('Release');
  });

  it('moves the Lead and the rows nested under it to the top', () => {
    const rows = [row('a'), row('lead', { lead: true }), row('sub', { reportsTo: 'lead' }), row('b')];
    expect(phoneLeadFirst(rows).map((r) => r.id)).toEqual(['lead', 'sub', 'a', 'b']);
  });

  it('leaves the list alone with no Lead, or a Lead nested under another orchestrator', () => {
    expect(phoneLeadFirst([row('a'), row('b')]).map((r) => r.id)).toEqual(['a', 'b']);
    const nested = [row('top'), row('lead', { lead: true, reportsTo: 'top' })];
    expect(phoneLeadFirst(nested).map((r) => r.id)).toEqual(['top', 'lead']);
  });

  it('puts an opened orchestration under the Lead, not above it', () => {
    const rows = [row('lead', { lead: true, role: 'Ship it' }), row('a')];
    expect(phoneUpsertOrchestration(rows, row('b')).map((r) => r.id)).toEqual(['lead', 'b', 'a']);
  });

  it('takes the opened row as the Mac sent it, so a cleared role clears', () => {
    const rows = [row('lead', { lead: true, role: 'Ship it' }), row('a')];
    const [first] = phoneUpsertOrchestration(rows, row('lead', { lead: true }));
    expect(first).toEqual(row('lead', { lead: true }));
  });

  it('says there is no Lead yet only when a new Mac lists none and the list is unfiltered', () => {
    expect(phoneNoLeadYet([], '', true)).toBe(true);
    expect(phoneNoLeadYet([row('a')], '', true)).toBe(true);
    expect(phoneNoLeadYet([row('lead', { lead: true })], '', true)).toBe(false);
    expect(phoneNoLeadYet([], 'docs', true)).toBe(false);
  });

  it('never says there is no Lead on an older Mac, which does not mark the Lead row', () => {
    // A v0.1.387 Mac has a Lead but sends no `lead` / `role` / `leadSupported`.
    expect(phoneNoLeadYet([row('the-lead', { title: 'Lead' }), row('a')], '', false)).toBe(false);
    expect(phoneNoLeadYet([], '', false)).toBe(false);
  });

  it('keeps a report under its own orchestrator when that orchestrator is opened above the Lead', () => {
    // After opening Other: [Other, Lead, Report→Other] must not become [Lead, Report, Other].
    const rows = [row('other'), row('lead', { lead: true }), row('report', { reportsTo: 'other' })];
    expect(phoneLeadFirst(rows).map((r) => r.id)).toEqual(['lead', 'other', 'report']);
    const listed = [row('lead', { lead: true }), row('sub', { reportsTo: 'lead' }), row('x'), row('other'), row('report', { reportsTo: 'other' })];
    const opened = phoneUpsertOrchestration(listed, row('other'));
    expect(opened.map((r) => r.id)).toEqual(['lead', 'sub', 'other', 'report', 'x']);
  });

  it('takes the Lead block by reportsTo ancestry, not by position', () => {
    const rows = [row('lead', { lead: true }), row('a'), row('deep', { reportsTo: 'sub' }), row('sub', { reportsTo: 'lead' })];
    expect(phoneLeadFirst(rows).map((r) => r.id)).toEqual(['lead', 'deep', 'sub', 'a']);
  });

  it('moves an opened sub-orchestrator with the tree it belongs to, keeping its nesting', () => {
    const listed = [row('lead', { lead: true }), row('x'), row('top'), row('mid', { reportsTo: 'top' })];
    const opened = phoneUpsertOrchestration(listed, row('mid', { reportsTo: 'top' }));
    expect(opened.map((r) => r.id)).toEqual(['lead', 'top', 'mid', 'x']);
    expect(opened.find((r) => r.id === 'mid')?.reportsTo).toBe('top');
  });

  it('finds the Lead by "lead" and by its role', () => {
    const rows = [row('l', { lead: true, title: 'Untitled', role: 'Triage the phone' }), row('a', { title: 'Release' })];
    expect(filterPhoneOrchestration(rows, 'lead').map((r) => r.id)).toEqual(['l']);
    expect(filterPhoneOrchestration(rows, 'triage').map((r) => r.id)).toEqual(['l']);
  });
});
