import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_CREATED_NOTICE, createInCloud } from './create-in-cloud';

const setBridge = (createCloudWorkspace: unknown) => ((globalThis as unknown as { window: unknown }).window = { sideboard: { createCloudWorkspace } });

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('New workspace → Where: Cloud', () => {
  it('sends the pushed branch and the draft, and says a finished create as a notice', async () => {
    const create = vi.fn(async () => ({ ok: true as const, workspaceId: 'w1' }));
    setBridge(create);
    const out = await createInCloud({ repoPath: '/r', selection: { kind: 'branch', ref: 'fix-it' }, prompt: '  go  ', agent: 'claude', attachments: 0 });
    expect(out).toEqual({ ok: true, notice: CLOUD_CREATED_NOTICE });
    expect(create).toHaveBeenCalledWith({ repoPath: '/r', sourceType: 'branch', sourceRef: 'fix-it', prompt: 'go', agent: 'claude', attachments: 0 });
  });

  it('starts a PR from its head branch, since the host refuses a PR (S2c), and refuses a PR with no branch here', async () => {
    const create = vi.fn(async () => ({ ok: true as const, workspaceId: 'w1', note: 'Its spend limit is not set yet (no Fly login). Run sideboard cloud status to set it.' }));
    setBridge(create);
    const out = await createInCloud({ repoPath: '/r', selection: { kind: 'pr', ref: '12', title: 'Fix it', headRefName: 'fix-it' }, prompt: '', agent: 'claude', attachments: 0 });
    expect(create).toHaveBeenCalledWith({ repoPath: '/r', sourceType: 'branch', sourceRef: 'fix-it', title: 'Fix it', agent: 'claude', attachments: 0 });
    // A create that could not set the spend limit says so, in the same notice.
    expect(out).toEqual({ ok: true, notice: `${CLOUD_CREATED_NOTICE} Its spend limit is not set yet (no Fly login). Run sideboard cloud status to set it.` });
    create.mockClear();
    expect(await createInCloud({ repoPath: '/r', selection: { kind: 'pr', ref: '12', title: 'Fix it' }, prompt: '', agent: 'claude', attachments: 0 })).toEqual({ ok: false, error: 'A cloud workspace starts from a pushed branch. Pick the PR’s branch instead.' });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a refusal or a thrown bridge call as an error', async () => {
    setBridge(async () => ({ ok: false, reason: 'Cloud workspaces are off (Settings → Advanced).' }));
    expect(await createInCloud({ repoPath: '/r', selection: null, prompt: '', agent: 'claude', attachments: 1 })).toEqual({ ok: false, error: 'Cloud workspaces are off (Settings → Advanced).' });
    setBridge(async () => {
      throw new Error('no host');
    });
    expect(await createInCloud({ repoPath: '/r', selection: null, prompt: '', agent: 'claude', attachments: 0 })).toEqual({ ok: false, error: 'no host' });
  });
});
