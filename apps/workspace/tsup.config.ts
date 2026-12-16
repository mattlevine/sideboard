import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/supervisor.ts', 'src/service.ts', 'src/agent-exec.ts', 'src/sprites-supervisor.ts', 'src/rekey.ts'],
  format: ['esm'],
  clean: true,
});
