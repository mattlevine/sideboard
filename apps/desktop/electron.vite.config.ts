import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      // CJS avoids Node ESM/CJS interop crashes with native deps (better-sqlite3).
      format: 'cjs',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
        },
        external: ['better-sqlite3', 'node-pty'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      format: 'cjs',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    server: {
      port: Number(process.env.PORT) || 5173,
      strictPort: true,
    },
    resolve: {
      alias: {
        // Pure helpers only — avoid bundling Node deps (execa) from @sideboard-ai/core.
        '@sideboard/message-parts': resolve(
          __dirname,
          '../../packages/core/src/agents/message-parts.ts',
        ),
        '@sideboard/injected-notices': resolve(
          __dirname,
          '../../packages/core/src/threads/injected-notices.ts',
        ),
        '@sideboard/usage': resolve(
          __dirname,
          '../../packages/core/src/agents/usage.ts',
        ),
        '@sideboard/claude-usage': resolve(
          __dirname,
          '../../packages/core/src/agents/claude-usage.ts',
        ),
        '@sideboard/usage-on-limit': resolve(
          __dirname,
          '../../packages/core/src/store/usage-on-limit.ts',
        ),
        '@sideboard/app-theme': resolve(__dirname, '../../packages/core/src/store/app-theme.ts'),
        '@sideboard/cloud-docs': resolve(__dirname, '../../packages/core/src/cloud/cloud-docs.ts'),
        '@sideboard/cloud-glyphs': resolve(__dirname, '../../packages/core/src/cloud/cloud-glyphs.ts'),
        '@sideboard/artifact-theme': resolve(
          __dirname,
          '../../packages/core/src/util/artifact-theme.ts',
        ),
        '@sideboard/context-estimate': resolve(
          __dirname,
          '../../packages/core/src/composer/context-estimate.ts',
        ),
        '@sideboard/worktree-labels': resolve(
          __dirname,
          '../../packages/core/src/git/worktree-labels.ts',
        ),
        '@sideboard/brightsy-targets': resolve(
          __dirname,
          '../../packages/core/src/agents/brightsy-targets.ts',
        ),
        '@sideboard/gh-errors': resolve(
          __dirname,
          '../../packages/core/src/git/gh-errors.ts',
        ),
        '@sideboard/diff-comment': resolve(
          __dirname,
          '../../packages/core/src/composer/diff-comment.ts',
        ),
        '@sideboard/code-ref': resolve(
          __dirname,
          '../../packages/core/src/composer/code-ref.ts',
        ),
        '@sideboard/agent-label': resolve(
          __dirname,
          '../../packages/core/src/agents/agent-label.ts',
        ),
        '@sideboard/teams': resolve(
          __dirname,
          '../../packages/core/src/git/teams.ts',
        ),
        '@sideboard/orchestrator-capable': resolve(
          __dirname,
          '../../packages/core/src/agents/orchestrator-capable.ts',
        ),
        '@sideboard/plan-ask-user': resolve(
          __dirname,
          '../../packages/core/src/plan/ask-user.ts',
        ),
        '@sideboard/plan-file': resolve(
          __dirname,
          '../../packages/core/src/plan/plan-present.ts',
        ),
        '@sideboard/agent-git-actions': resolve(
          __dirname,
          '../../packages/core/src/git/agent-git-actions.ts',
        ),
        '@sideboard/branch-prefix': resolve(
          __dirname,
          '../../packages/core/src/git/branch-prefix.ts',
        ),
        '@sideboard/review-request-template': resolve(
          __dirname,
          '../../packages/core/src/review/review-request-template.ts',
        ),
        '@sideboard/issue-source-labels': resolve(
          __dirname,
          '../../packages/core/src/store/issue-source-labels.ts',
        ),
        '@sideboard/home-board': resolve(
          __dirname,
          '../../packages/core/src/board/home-board.ts',
        ),
        '@sideboard/mcp-app-agents': resolve(
          __dirname,
          '../../packages/core/src/mcp-ui/app-agents.ts',
        ),
        '@sideboard/org-tree': resolve(
          __dirname,
          '../../packages/core/src/orchestrator/org-tree.ts',
        ),
        '@sideboard/order-view': resolve(
          __dirname,
          '../../packages/core/src/order/order-view.ts',
        ),
        '@sideboard/implied-first-prompt': resolve(
          __dirname,
          '../../packages/core/src/threads/implied-first-prompt.ts',
        ),
        '@sideboard/history-retention': resolve(
          __dirname,
          '../../packages/core/src/store/history-retention.ts',
        ),
        '@sideboard/phone-artifact': resolve(
          __dirname,
          '../../packages/core/src/remote/phone-artifact.ts',
        ),
        '@sideboard/mcp-ui': resolve(__dirname, '../../packages/core/src/mcp-ui/client.ts'),
        '@sideboard/file-ref': resolve(
          __dirname,
          '../../packages/core/src/util/file-ref.ts',
        ),
        '@sideboard/listener-batch-window': resolve(
          __dirname,
          '../../packages/core/src/listeners/batch-window.ts',
        ),
        '@sideboard/schedule-health': resolve(
          __dirname,
          '../../packages/core/src/store/schedule-health.ts',
        ),
        '@sideboard/orchestrator-ancestor': resolve(
          __dirname,
          '../../packages/core/src/orchestrator/orchestrator-ancestor.ts',
        ),
        '@sideboard/tool-images': resolve(
          __dirname,
          '../../packages/core/src/agents/tool-images.ts',
        ),
        '@sideboard/mcp-policy-widen': resolve(
          __dirname,
          '../../packages/core/src/cloud/mcp-policy-widen.ts',
        ),

      },
    },
    optimizeDeps: {
      // Never prebundle the Cursor SDK into the renderer — it ships broken .d.ts/.map
      // graphs that blow up esbuild when pulled via the @sideboard-ai/core barrel.
      // Also keep Node-only execa/unicorn-magic out of client dep optimization.
      exclude: [
        '@cursor/sdk',
        '@sideboard-ai/core',
        'execa',
        'npm-run-path',
        'unicorn-magic',
      ],
      include: ['@brightsy/client'],
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
        },
      },
    },
    plugins: [react()],
  },
});
