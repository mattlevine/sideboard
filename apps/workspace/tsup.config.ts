import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/supervisor.ts', 'src/service.ts', 'src/agent-exec.ts'],
  format: ['esm'],
  clean: true,
});
