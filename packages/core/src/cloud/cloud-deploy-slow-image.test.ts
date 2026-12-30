import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOUD_ENROLL_TTL_MS } from '../relay/cloud-store.js';
import { deploy } from './cli/deploy.js';
import { readMacCloudState } from './mac-state.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { until } from './testing/cloud-stack.js';

/**
 * Getting a release's image can take longer than the relay's enrollment token lives: on Sprites it is a download of
 * the host bundle. Only `Date.now` jumps (and keeps running): the relay and the host behind the fake Machines API are real.
 */
describe('deploy, when the release’s image takes longer to get than an enrollment lasts', () => {
  let stack: CliStack;
  afterEach(async () => {
    vi.restoreAllMocks();
    await stack?.close();
  });

  it('enrolls only once it has the image, so the host still registers', async () => {
    stack = await startCliStack();
    const resolve = stack.deps.resolveImage;
    let enrolledBeforeImage: boolean | undefined;
    let slowed = false;
    const running = deploy(
      {
        ...stack.deps,
        resolveImage: async (release) => {
          enrolledBeforeImage = Boolean(readMacCloudState(stack.dir).relay);
          const image = await resolve(release);
          const real = Date.now.bind(Date);
          vi.spyOn(Date, 'now').mockImplementation(() => real() + CLOUD_ENROLL_TTL_MS + 60_000);
          slowed = true;
          return image;
        },
      },
      { waitForApprovalMs: 20_000 },
    );
    running.catch(() => {});
    // `until` times itself by that clock, so it starts after the jump.
    for (let i = 0; i < 500 && !slowed; i++) await new Promise((done) => setTimeout(done, 10));
    await until(() => Boolean(readMacCloudState(stack.dir).execKey), 10_000, 'deploy read the key');
    const agent = stack.agent();
    await agent.start();
    const rejected = () => stack.hostLog.some((line) => line.includes('enrollment token rejected'));
    await until(() => agent.status().view.kind === 'approve' || rejected(), 10_000, 'the relay answered the host');
    expect(rejected()).toBe(false);
    expect((await agent.approve([])).ok).toBe(true);
    expect((await running).approved).toBe(true);
    expect(enrolledBeforeImage).toBe(false);
  }, 40_000);
});
