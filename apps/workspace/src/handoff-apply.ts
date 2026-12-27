import { runHandoffApply } from '@sideboard-ai/core';

/**
 * Runs as uid `agent`, started by the workspace host when it takes over from
 * the person's Mac (docs/system/self-hosted-cloud.md §25.3): one job on stdin,
 * one line of answer on stdout.
 */
await runHandoffApply();
