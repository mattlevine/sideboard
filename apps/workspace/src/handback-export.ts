import { runHandbackExport } from '@sideboard-ai/core';

/**
 * Runs as uid `agent`, started by the workspace host when the work goes back to
 * the person's Mac (docs/system/self-hosted-cloud.md §25.3): one job on stdin,
 * one line of answer on stdout.
 */
await runHandbackExport();
