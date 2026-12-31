import { runFolderMain } from '@sideboard-ai/core';

/**
 * Root's work on a prompt run's files, started by the workspace host through one
 * sudo rule: one job on stdin, one line of answer on stdout
 * (docs/system/cloud-automations-prompts.md).
 */
await runFolderMain();
