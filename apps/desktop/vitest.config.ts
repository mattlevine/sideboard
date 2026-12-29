import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { testWorkers } from '../../packages/core/vitest.config';

const core = (rel: string) => resolve(__dirname, '../../packages/core/src', rel);

export default defineConfig({
  root: __dirname,
  // The phone components a test renders (apps/mobile) have no React import, as under Expo.
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.ts'],
    // Same throwaway store, home, and env as core (never the real Sideboard store).
    setupFiles: [core('test-setup.ts')],
    maxWorkers: testWorkers(),
  },
  resolve: {
    alias: {
      '@sideboard/message-parts': core('agents/message-parts.ts'),
      '@sideboard/injected-notices': core('threads/injected-notices.ts'),
      '@sideboard/usage': core('agents/usage.ts'),
      '@sideboard/claude-usage': core('agents/claude-usage.ts'),
      '@sideboard/usage-on-limit': core('store/usage-on-limit.ts'),
      '@sideboard/app-theme': core('store/app-theme.ts'),
      '@sideboard/artifact-theme': core('util/artifact-theme.ts'),
      '@sideboard/context-estimate': core('composer/context-estimate.ts'),
      // Tests only: compaction's archive must keep what the side column reopens.
      '@sideboard/context-compact': core('composer/context-compact.ts'),
      '@sideboard/worktree-labels': core('git/worktree-labels.ts'),
      '@sideboard/brightsy-targets': core('agents/brightsy-targets.ts'),
      '@sideboard/gh-errors': core('git/gh-errors.ts'),
      '@sideboard/diff-comment': core('composer/diff-comment.ts'),
      '@sideboard/code-ref': core('composer/code-ref.ts'),
      '@sideboard/agent-label': core('agents/agent-label.ts'),
      '@sideboard/teams': core('git/teams.ts'),
      '@sideboard/orchestrator-capable': core('agents/orchestrator-capable.ts'),
      '@sideboard/plan-ask-user': core('plan/ask-user.ts'),
      '@sideboard/plan-file': core('plan/plan-present.ts'),
      '@sideboard/agent-git-actions': core('git/agent-git-actions.ts'),
      '@sideboard/branch-prefix': core('git/branch-prefix.ts'),
      '@sideboard/review-request-template': core('review/review-request-template.ts'),
      '@sideboard/issue-source-labels': core('store/issue-source-labels.ts'),
      '@sideboard/home-board': core('board/home-board.ts'),
      '@sideboard/mcp-app-agents': core('mcp-ui/app-agents.ts'),
      '@sideboard/mcp-ui': core('mcp-ui/client.ts'),
      '@sideboard/org-tree': core('orchestrator/org-tree.ts'),
      '@sideboard/order-view': core('order/order-view.ts'),
      '@sideboard/implied-first-prompt': core('threads/implied-first-prompt.ts'),
      '@sideboard/history-retention': core('store/history-retention.ts'),
      '@sideboard/phone-artifact': core('remote/phone-artifact.ts'),
      '@sideboard/file-ref': core('util/file-ref.ts'),
      '@sideboard/listener-batch-window': core('listeners/batch-window.ts'),
      '@sideboard/schedule-health': core('store/schedule-health.ts'),
      '@sideboard/orchestrator-ancestor': core('orchestrator/orchestrator-ancestor.ts'),
      '@sideboard/tool-images': core('agents/tool-images.ts'),
      '@sideboard/cloud-docs': core('cloud/cloud-docs.ts'),
      '@sideboard/cloud-glyphs': core('cloud/cloud-glyphs.ts'),
      '@sideboard/mcp-policy-widen': core('cloud/mcp-policy-widen.ts'),
    },
  },
});
