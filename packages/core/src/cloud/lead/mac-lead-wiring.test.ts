import { describe, expect, it, vi } from 'vitest';
import { CloudClientError, type CloudClient } from '../client/cloud-client.js';
import { leadLink } from './mac-lead-wiring.js';

describe('F11: what the Mac says to the cloud', () => {
  it('gives up a connection that stops answering, so it is made again', async () => {
    const close = vi.fn();
    let why = 'lead-beat timed out';
    const client = { role: 'owner', close, request: async () => Promise.reject(new CloudClientError(why)) } as unknown as CloudClient;
    await expect(leadLink(() => client).request({ type: 'lead-beat' } as never)).rejects.toThrow('timed out');
    expect(close).toHaveBeenCalledOnce();

    why = 'cloud host busy';
    await expect(leadLink(() => client).request({ type: 'lead-beat' } as never)).rejects.toThrow('busy');
    expect(close).toHaveBeenCalledOnce();
  });
});
