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

  it('keeps the Lead label and role when a reply for its chat leaves them out', () => {
    const rows = [row('lead', { lead: true, role: 'Ship it' }), row('a')];
    const [first] = phoneUpsertOrchestration(rows, row('lead', { title: 'Lead' }));
    expect(first).toMatchObject({ id: 'lead', lead: true, role: 'Ship it' });
  });

  it('says there is no Lead yet only on the unfiltered list', () => {
    expect(phoneNoLeadYet([], '')).toBe(true);
    expect(phoneNoLeadYet([row('a')], '')).toBe(true);
    expect(phoneNoLeadYet([row('lead', { lead: true })], '')).toBe(false);
    expect(phoneNoLeadYet([], 'docs')).toBe(false);
  });

  it('finds the Lead by "lead" and by its role', () => {
    const rows = [row('l', { lead: true, title: 'Untitled', role: 'Triage the phone' }), row('a', { title: 'Release' })];
    expect(filterPhoneOrchestration(rows, 'lead').map((r) => r.id)).toEqual(['l']);
    expect(filterPhoneOrchestration(rows, 'triage').map((r) => r.id)).toEqual(['l']);
  });
});
