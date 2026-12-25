import { expect, it, vi } from 'vitest';
import { EgressAudit } from './egress-audit.js';

const refused = { name: 'refused.invalid', type: 16, answer: 'refused' } as const;

it('keeps refusals through a disconnect and a busy host, with only one batch in flight', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(503)
    .mockResolvedValue(200);
  const audit = new EgressAudit(post);
  audit.dns(refused);
  audit.dns({ ...refused, answer: 'sentinel' });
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

const unique = (i: number) => ({ ...refused, name: `name-${i}.invalid` });
const post200 = () => vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValue(200);
const delivered = (post: ReturnType<typeof post200>) => post.mock.calls.flatMap(([events]) => {
  expect(events.length).toBeLessThanOrEqual(50);
  expect(Buffer.byteLength(JSON.stringify({ events }))).toBeLessThanOrEqual(64 * 1024);
  return events;
});

it('delivers every record of a burst far past one batch, with identical repeats as one counted record', async () => {
  const post = post200();
  const audit = new EgressAudit(post);
  for (let i = 0; i < 20_000; i++) audit.dns(unique(i));
  for (let i = 0; i < 50_000; i++) audit.dns(refused);
  audit.egress({ host: 'later.invalid', allowed: false, port: 443, reason: 'private' });
  await audit.flush();
  const all = delivered(post);
  expect(all.filter((e) => e.event === 'egress-audit-overflow')).toEqual([]);
  expect(all).toHaveLength(20_002);
  expect(new Set(all.map((e) => e.data.name)).size).toBe(20_002);
  expect(all.find((e) => e.data.name === refused.name)!.data).toEqual({ ...refused, count: 50_000 });
  expect(post.mock.calls[0]![0].map((e) => e.data.host)).toContain('later.invalid');
});

it('holds a bounded backlog while the host is unreachable and reports exactly how many records were lost', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockRejectedValue(new Error('offline'));
  const audit = new EgressAudit(post);
  // Worst-case names, which JSON escapes to six bytes a character.
  const name = (i: number) => `${i}`.padEnd(200, '\0');
  const flood = async (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      audit.dns({ ...refused, name: name(i) });
      if (i % 1000 === 0) await audit.flush();
    }
  };
  await flood(0, 20_000);
  await flood(20_000, 40_000);
  post.mockReset().mockResolvedValue(200);
  await audit.flush();
  const all = delivered(post);
  const kept = all.filter((e) => e.event === 'dns-refused');
  // Everything it held: at most the query budget plus the one batch awaiting an answer.
  expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(4 * 1024 * 1024 + 64 * 1024);
  const lost = all.filter((e) => e.event === 'egress-audit-overflow').reduce((n, e) => n + (e.data.dropped as number), 0);
  expect(lost).toBeGreaterThan(30_000);
  expect(kept.length + lost).toBe(40_000);
});

it('keeps room for connection refusals when a DNS flood has filled its own', async () => {
  const post = post200();
  const audit = new EgressAudit(post);
  for (let i = 0; i < 60_000; i++) audit.dns(unique(i));
  for (let i = 0; i < 2000; i++) audit.egress({ host: `host-${i}.invalid`, allowed: false, port: 443, reason: 'private' });
  await audit.flush();
  const all = delivered(post);
  expect(all.filter((e) => e.event === 'egress-refused').map((e) => e.data.host)).toEqual(Array.from({ length: 2000 }, (_, i) => `host-${i}.invalid`));
  const dns = all.filter((e) => e.event === 'dns-refused').length;
  expect(dns).toBeLessThan(60_000);
  expect(all.filter((e) => e.event === 'egress-audit-overflow')).toEqual([{ event: 'egress-audit-overflow', data: { dropped: 60_000 - dns } }]);
  expect(post.mock.calls[0]![0].map((e) => e.event)).toEqual(expect.arrayContaining(['egress-refused', 'dns-refused']));
});

it('resends an unanswered batch unchanged, so repeats and losses during the wait are not counted twice', async () => {
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockRejectedValueOnce(new Error('lost reply')).mockResolvedValue(200);
  const audit = new EgressAudit(post);
  audit.dns(refused);
  audit.dns(refused);
  await audit.flush();
  audit.dns(refused);
  await audit.flush();
  expect(post.mock.calls.map(([batch]) => batch.map((e) => e.data.count ?? 1))).toEqual([[2], [2], [1]]);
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

it('records every host reached, once in ten minutes for each name and port, however often it is reached', async () => {
  let now = 1_000_000;
  const post = vi.fn<ConstructorParameters<typeof EgressAudit>[0]>().mockResolvedValue(200);
  const audit = new EgressAudit(post, () => now);
  const reach = (host: string, port = 443) => audit.egress({ host, port, allowed: true, reason: 'public address' });
  reach('github.com');
  reach('example.org');
  reach('example.org');
  reach('example.org', 80);
  now += 10 * 60_000 - 1;
  reach('example.org');
  await audit.flush();
  const sent = () => post.mock.calls.flatMap(([b]) => b.map((e) => [e.event, e.data.host, e.data.port]));
  expect(sent()).toEqual([
    ['egress-allowed', 'github.com', 443],
    ['egress-allowed', 'example.org', 443],
    ['egress-allowed', 'example.org', 80],
  ]);
  now += 1;
  reach('example.org');
  await audit.flush();
  expect(sent()).toHaveLength(4);
});
