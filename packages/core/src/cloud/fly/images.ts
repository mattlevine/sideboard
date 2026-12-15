/**
 * The cloud host image for a release, pinned by digest (T10, §9.3). The
 * release workflow pushes `ghcr.io/<owner>/sideboard-cloud-host:<version>`;
 * `deploy` turns that tag into `…@sha256:<digest>` with the registry API
 * (anonymous pull token, then the manifest's `Docker-Content-Digest`), and the
 * machine runs that exact digest. A tag alone is never deployed.
 */

export const CLOUD_HOST_REPO = 'mattlevine/sideboard-cloud-host';

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export async function resolveCloudHostImage(
  release: string,
  opts: { repo?: string; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  if (!/^\d+\.\d+\.\d+$/.test(release)) throw new Error(`Not a release version: ${release}`);
  const repo = opts.repo ?? process.env.SIDEBOARD_CLOUD_IMAGE_REPO?.trim() ?? CLOUD_HOST_REPO;
  const f = opts.fetchImpl ?? fetch;
  const tokenRes = await f(`https://ghcr.io/token?scope=repository:${repo}:pull`);
  if (!tokenRes.ok) throw new Error(`GHCR refused a pull token for ${repo} (HTTP ${tokenRes.status}). Is the image public?`);
  const { token } = (await tokenRes.json()) as { token?: string };
  const res = await f(`https://ghcr.io/v2/${repo}/manifests/${release}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token ?? ''}`, Accept: ACCEPT },
  });
  const digest = res.headers.get('docker-content-digest') ?? '';
  if (!res.ok || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`No cloud host image for release ${release} on ghcr.io/${repo} (HTTP ${res.status}).`);
  }
  return `ghcr.io/${repo}@${digest}`;
}

/** The workspace image (§7, §9.3): the same release tag, its own repository, pinned the same way. */
export const WORKSPACE_REPO = 'mattlevine/sideboard-workspace';

export function resolveWorkspaceImage(release: string, opts: { fetchImpl?: typeof fetch } = {}): Promise<string> {
  return resolveCloudHostImage(release, { repo: process.env.SIDEBOARD_WORKSPACE_IMAGE_REPO?.trim() || WORKSPACE_REPO, ...opts });
}
