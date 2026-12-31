import { randomBytes } from 'node:crypto';

/** A cloud host's id and label (cloud-store.ts). */

export const CLOUD_DEVICE_PREFIX = 'cloud-';
const LABEL_MAX = 60;

export function newDeviceId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return `${CLOUD_DEVICE_PREFIX}${[...randomBytes(16)].map((b) => alphabet[b % 32]).join('')}`;
}

export function cleanCloudLabel(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  return text.slice(0, LABEL_MAX) || 'Cloud';
}
