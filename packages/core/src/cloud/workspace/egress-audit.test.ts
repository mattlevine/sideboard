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

it('drains a healthy backlog in one flush, including events queued during delivery', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValue(200);
  const audit = new EgressAudit(post);
  for (let i = 0; i < 125; i++) audit.dns({ ...refused, name: `q${i}.invalid` });
  const draining = audit.flush();
  audit.dns(refused);
  await audit.flush();
  await draining;
  expect(post.mock.calls.map(([batch]) => batch.length)).toEqual([50, 50, 26]);
  expect(post.mock.calls.at(-1)![0].at(-1)!.data).toEqual(refused);
});

it('stops on a failed batch and resumes there without resending acknowledged events', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>()
    .mockResolvedValueOnce(200)
    .mockResolvedValueOnce(503)
    .mockResolvedValue(200);
  const audit = new EgressAudit(post);
  for (let i = 0; i < 110; i++) audit.dns({ ...refused, name: `q${i}.invalid` });
  await audit.flush();
  expect(post).toHaveBeenCalledTimes(2);
  await audit.flush();
  expect(post.mock.calls.map(([batch]) => batch[0]!.data.name)).toEqual(['q0.invalid', 'q50.invalid', 'q50.invalid', 'q100.invalid']);
});

it('records a host reached through open egress once in ten minutes, and never a listed one', async () => {
  let now = 1_000_000;
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValue(200);
  const audit = new EgressAudit(post, () => now);
  const reach = (host: string, port = 443) => audit.egress({ host, port, allowed: true, reason: 'open egress', open: true });
  audit.egress({ host: 'github.com', port: 443, allowed: true, reason: 'allowlisted', open: false });
  reach('example.org');
  reach('example.org');
  reach('example.org', 80);
  now += 10 * 60_000 - 1;
  reach('example.org');
  await audit.flush();
  const sent = () => post.mock.calls.flatMap(([b]) => b.map((e) => [e.event, e.data.host, e.data.port]));
  expect(sent()).toEqual([
    ['egress-allowed', 'example.org', 443],
    ['egress-allowed', 'example.org', 80],
  ]);
  now += 1;
  reach('example.org');
  await audit.flush();
  expect(sent()).toHaveLength(3);
});
