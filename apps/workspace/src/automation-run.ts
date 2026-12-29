import { automationMain } from '@sideboard-ai/core';

/**
 * One firing of a cloud automation, in its own Sprite: the cloud host runs it
 * as root over the Sprites exec API
 * (docs/system/cloud-automations-sandbox.md).
 */
await automationMain(process.argv.slice(2));
