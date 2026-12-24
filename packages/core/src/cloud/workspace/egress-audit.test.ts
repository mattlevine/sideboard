import { expect, it, vi } from 'vitest';
import { EgressAudit } from './egress-audit.js';

const refused = { name: 'unlisted.invalid', type: 1, answer: 'nxdomain' } as const;

it('keeps refusals through a disconnect and a busy host, with only one batch in flight', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(503)
    .mockResolvedValue(200);
  const audit = new EgressAudit(post);
  audit.dns(refused);
  audit.dns({ ...refused, answer: 'sentinel' });
  audit.egress({ port: 443, host: 'github.com', allowed: true, reason: 'allowlisted' });
  await audit.flush();
  await audit.flush();
  const ack = audit.flush();
  audit.egress({ port: 443, host: 'private.invalid', allowed: false, reason: 'private' });
  await audit.flush();
  await ack;
  await audit.flush();
  await audit.flush();
  const dns = [{ event: 'dns-refused', data: refused }];
  expect(post.mock.calls.map(([batch]) => batch)).toEqual([
    dns, dns, dns, [{ event: 'egress-refused', data: { host: 'private.invalid', port: 443, reason: 'private' } }],
  ]);
});

it('bounds the backlog, reports lost events once and respects both router limits', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValueOnce(503).mockResolvedValue(200);
  const audit = new EgressAudit(post);
  for (let i = 0; i < 1002; i++) audit.dns({ ...refused, name: '\0'.repeat(200) });
  for (let i = 0; i < 30; i++) await audit.flush();
  expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
  const accepted = post.mock.calls.slice(1).flatMap(([events]) => {
    expect(events.length).toBeLessThanOrEqual(50);
    expect(Buffer.byteLength(JSON.stringify({ events }))).toBeLessThanOrEqual(64 * 1024);
    return events;
  });
  expect(accepted[0]).toEqual({ event: 'egress-audit-overflow', data: { dropped: 2 } });
  expect(accepted.slice(1).filter((e) => e.event === 'dns-refused')).toHaveLength(1000);
  expect(accepted).toHaveLength(1001);
});

it('reserves connection capacity during a DNS burst, including while the router acknowledges a batch', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValue(200);
  const audit = new EgressAudit(post);
  for (let i = 0; i < 1000; i++) audit.dns({ ...refused, name: `name-${i}.invalid` });
  const inFlight = audit.flush();
  for (let i = 0; i < 51; i++) audit.egress({ host: `host-${i}.invalid`, allowed: false, port: 443, reason: 'unlisted' });
  await inFlight;
  for (let i = 0; i < 25; i++) await audit.flush();
  const batches = post.mock.calls.map(([events]) => events);
  expect(batches[1]!.map((e) => e.event)).toContain('egress-refused');
  expect(batches[1]!.map((e) => e.event)).toContain('dns-refused');
  const all = batches.flat();
  expect(all.filter((e) => e.event === 'egress-audit-overflow')).toEqual([{ event: 'egress-audit-overflow', data: { dropped: 1 } }]);
  expect(all.filter((e) => e.event === 'egress-refused').map((e) => e.data.host)).toEqual(Array.from({ length: 50 }, (_, i) => `host-${i}.invalid`));
  expect(all.filter((e) => e.event === 'dns-refused')).toHaveLength(1000);
});
