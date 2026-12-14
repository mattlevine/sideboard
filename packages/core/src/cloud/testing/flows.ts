import { addClient, approveCloudHost } from '../client/client-flows.js';
import { MemoryClientStore } from '../client/client-state.js';
import type { CloudClient } from '../client/cloud-client.js';
import type { CloudStack } from './cloud-stack.js';

/** Deploying Mac approves with the exec key; returns the owner client in an open session. */
export async function approveAsOwner(stack: CloudStack, items: Parameters<typeof approveCloudHost>[1]['items'] = [], via?: string) {
  const mac = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), ...(via ? { via } : {}) });
  await mac.connect();
  await mac.openSession();
  const result = await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items, onCommitted: () => {} });
  return { mac, result };
}

/** The owner adds a phone; returns the phone client with an open, attested session. */
export async function addPhone(stack: CloudStack, mac: CloudClient, label = 'Phone') {
  const store = new MemoryClientStore({ pinnedHostKey: stack.execKey(), bootstrapKey: mac.state.bootstrapKey });
  const phone = stack.client({ store, credentials: { sessionTokens: [stack.phoneSession] } });
  await addClient(mac, phone.device.publicKey, label);
  await phone.connect();
  await phone.openSession();
  return phone;
}

