import { describe, expect, it } from 'vitest';
import { appearsIn, protectedReason, valueTypeReason } from './responder-values.js';

const none = { addresses: [], accounts: [], keys: [] };
const guard = { keyIds: ['key_own0001'], secrets: ['sk_live_9f8e7d6c5b4a'] };

describe('value types', () => {
  it('takes public addresses only', () => {
    for (const ok of ['203.0.113.7', '198.51.100.1', '2001:db8::7']) expect(valueTypeReason('address', ok)).toBeNull();
    const bad = [
      '10.0.0.1', '172.16.4.2', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:203.0.113.7', '::ffff:cb00:7107', '64:ff9b::cb00:7107', '2002:cb00:7107::1', '::ffff:0:a00:1', '4000::1', '5f00::1', '192.88.99.1',
      '203.0.113.0/24', '203.0.113.007', '3405803783', '0xcb.0.113.7', 'example.com', 'fe80::1%en0', ' 203.0.113.7', '203.0.113.7\n', '',
    ];
    for (const value of bad) expect(valueTypeReason('address', value), JSON.stringify(value)).not.toBeNull();
  });

  it('takes strict account and key ids', () => {
    for (const type of ['account', 'key'] as const) {
      for (const ok of ['0b0e7c1a-2222-4333-8444-555566667777', 'acct_000123', '900412']) expect(valueTypeReason(type, ok)).toBeNull();
      const bad = [
        'administrator', 'ab1', 'a1b2c3;drop', "a1b2c3'--", 'abc123--x', 'abc 1234', 'abc123/../x', 'abc123?x=1', 'abc123#x',
        'user@example.com', '-abc1234', 'abc1234-', '%2e%2e1234', 'abc1234\nx', `a1${'x'.repeat(200)}`,
      ];
      for (const value of bad) expect(valueTypeReason(type, value), JSON.stringify(value)).not.toBeNull();
    }
  });
});

describe('verbatim in the text', () => {
  it('matches an IPv4 address only as itself', () => {
    for (const text of ['from 203.0.113.5.', '203.0.113.5:443 denied', 'ip=203.0.113.5,', '[203.0.113.5]', '203.0.113.5']) {
      expect(appearsIn(text, 'address', '203.0.113.5'), text).toBe(true);
    }
    for (const text of ['203.0.113.50', '1203.0.113.5', '1.203.0.113.5', '203.0.113.5.6', '203.0.113', '203,0,113,5']) {
      expect(appearsIn(text, 'address', '203.0.113.5'), text).toBe(false);
    }
  });

  it('matches an IPv6 address only as itself, in the same spelling', () => {
    for (const text of ['src [2001:db8::5]:443', 'from 2001:db8::5.', 'ip: 2001:db8::5', 'ip:2001:db8::5']) {
      expect(appearsIn(text, 'address', '2001:db8::5'), text).toBe(true);
    }
    for (const text of ['2001:db8::50', '2001:db8::5:1', 'a2001:db8::5', '1:2001:db8::5', '2001:DB8::5', '2001:db8:0::5']) {
      expect(appearsIn(text, 'address', '2001:db8::5'), text).toBe(false);
    }
  });

  it('matches an id only as a whole word', () => {
    expect(appearsIn('account acct_000123 failed', 'account', 'acct_000123')).toBe(true);
    expect(appearsIn('{"id":"acct_000123"}', 'account', 'acct_000123')).toBe(true);
    for (const text of ['xacct_000123', 'acct_0001234', 'acct_000123-old', 'ACCT_000123']) expect(appearsIn(text, 'account', 'acct_000123'), text).toBe(false);
  });
});

describe('the protected list', () => {
  it('covers ranges, in every spelling of IPv6', () => {
    const protect = { ...none, addresses: ['198.51.100.0/24', '203.0.113.9', '2001:db8:1::/48'] };
    expect(protectedReason(protect, guard, 'address', '198.51.100.200')).toBeTruthy();
    expect(protectedReason(protect, guard, 'address', '203.0.113.9')).toBeTruthy();
    expect(protectedReason(protect, guard, 'address', '2001:DB8:1:0:0:0:0:5')).toBeTruthy();
    expect(protectedReason(protect, guard, 'address', '203.0.113.10')).toBeNull();
    expect(protectedReason(protect, guard, 'address', '2001:db8:2::5')).toBeNull();
  });

  it('refuses everything when an entry cannot be read', () => {
    for (const entry of ['office', '203.0.113.0/33', '203.0.113.0/', '203.0.113.0/8/8']) {
      expect(protectedReason({ ...none, addresses: [entry] }, guard, 'address', '203.0.113.10'), entry).toBeTruthy();
    }
  });

  it('covers accounts and keys whatever their case or dashes, and the host’s own keys', () => {
    const protect = { addresses: [], accounts: ['0B0E7C1A-2222-4333-8444-555566667777'], keys: ['key_team0002'] };
    expect(protectedReason(protect, guard, 'account', '0b0e7c1a222243338444555566667777')).toBeTruthy();
    expect(protectedReason(protect, guard, 'key', 'key_team0002')).toBeTruthy();
    expect(protectedReason(protect, guard, 'key', 'key_own0001')).toBeTruthy();
    expect(protectedReason(protect, guard, 'key', 'sk_live_9f8e')).toBeTruthy();
    expect(protectedReason(protect, guard, 'account', 'acct_000123')).toBeNull();
  });
});
