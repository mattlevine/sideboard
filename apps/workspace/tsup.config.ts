import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/supervisor.ts', 'src/service.ts', 'src/agent-exec.ts', 'src/sprites-supervisor.ts', 'src/rekey.ts', 'src/handoff-apply.ts', 'src/handback-export.ts', 'src/automation-run.ts', 'src/run-folder.ts'],
  format: ['esm'],
  clean: true,
});
