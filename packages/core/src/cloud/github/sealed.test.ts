import { describe, expect, it } from 'vitest';
import { gitRequest } from './policy.js';
import { graphqlVerdict } from './graphql-policy.js';
import { sealedRefusal, TRIAL_READS_ONLY } from './sealed.js';
import { takeoverGraphqlRefusal } from './takeover.js';

const allowed = (method: string, host: string, url: string): boolean => {
  const at = new URL(url, `https://${host}`);
  const segments = at.pathname.split('/').filter(Boolean);
  return sealedRefusal({ method, host, segments, git: gitRequest(method, segments, at.searchParams), repo: 'example/widgets' }) === null;
};

describe('a sealed run at GitHub', () => {
  it.each([
    ['GET', 'github.com', '/example/widgets.git/info/refs?service=git-upload-pack'],
    ['POST', 'github.com', '/example/widgets.git/git-upload-pack'],
    ['GET', 'github.com', '/example/widgets/releases/download/v1/a.tgz'],
    ['GET', 'api.github.com', '/repos/example/widgets/issues'],
    ['GET', 'api.github.com', '/repos/another/thing/pulls'],
    ['GET', 'api.github.com', '/advisories'],
    ['POST', 'api.github.com', '/graphql'],
    ['GET', 'raw.githubusercontent.com', '/another/thing/main/a.txt'],
    ['GET', 'codeload.github.com', '/example/widgets/tar.gz/main'],
  ])('reads: %s %s%s', (method, host, url) => {
    expect(allowed(method, host, url)).toBe(true);
  });

  it.each([
    ['GET', 'github.com', '/example/widgets.git/info/refs?service=git-receive-pack'],
    ['POST', 'github.com', '/example/widgets.git/git-receive-pack'],
    ['POST', 'github.com', '/example/widgets.git/info/lfs/objects/batch'],
    ['GET', 'github.com', '/another/thing.git/info/refs?service=git-upload-pack'],
    ['GET', 'github.com', '/another/thing'],
    ['POST', 'api.github.com', '/repos/example/widgets/issues'],
    ['PATCH', 'api.github.com', '/repos/example/widgets'],
    ['PUT', 'api.github.com', '/repos/example/widgets/pulls/1/merge'],
    ['DELETE', 'api.github.com', '/repos/example/widgets/git/refs/heads/x'],
    ['GET', 'api.github.com', '/repos/another/thing/releases/assets/1'],
    ['GET', 'api.github.com', '/repositories/1/releases/assets/2'],
    ['GET', 'camo.githubusercontent.com', '/digest/68747470'],
    ['PUT', 'uploads.github.com', '/repos/example/widgets/releases/1/assets'],
    ['GET', 'models.github.ai', '/catalog/models'],
    ['GET', 'api.githubcopilot.com', '/mcp'],
    ['GET', 'ghcr.io', '/v2/'],
    ['POST', 'raw.githubusercontent.com', '/x'],
  ])('refuses: %s %s%s', (method, host, url) => {
    expect(allowed(method, host, url)).toBe(false);
  });

  it('knows a mutation by what was parsed, not by how its text begins', () => {
    const mutation = 'mutation { createIssue(input: { repositoryId: "R", title: "t" }) { clientMutationId } }';
    for (const query of [mutation, `"a description" ${mutation}`]) {
      const verdict = graphqlVerdict({ query });
      expect(verdict.ok && verdict.operation).toBe('mutation');
      expect(verdict.ok && verdict.body.query.startsWith('mutation')).toBe(true);
      expect(verdict.ok && takeoverGraphqlRefusal(verdict)).toContain('createIssue');
    }
  });
});

describe('a trial run of an open automation at GitHub', () => {
  const asked = (method: string, host: string, url: string) => {
    const at = new URL(url, `https://${host}`);
    const segments = at.pathname.split('/').filter(Boolean);
    return sealedRefusal({ method, host, segments, git: gitRequest(method, segments, at.searchParams), repo: 'example/widgets', anyRepo: true, why: TRIAL_READS_ONLY });
  };

  it('reads any repository, as its runs do, and writes nothing', () => {
    expect(asked('GET', 'github.com', '/another/thing.git/info/refs?service=git-upload-pack')).toBeNull();
    expect(asked('GET', 'github.com', '/another/thing')).toBeNull();
    expect(asked('POST', 'github.com', '/example/widgets.git/git-receive-pack')).toContain('a trial run only reads GitHub');
    expect(asked('POST', 'api.github.com', '/repos/example/widgets/issues')).toContain('a trial run only reads GitHub');
  });
});
