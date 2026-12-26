/**
 * The watchdog's entry point (`dist/cloud/lead/watchdog-runner.js`), started by
 * `watchdog-client.ts`. It outlives the app, so nothing here may end it early.
 */
import { runWatchdog } from './watchdog.js';

for (const signal of ['SIGINT', 'SIGHUP'] as const) process.on(signal, () => {});
// A closed pipe is the app gone, which is what this process is for.
process.stdout.on('error', () => {});

runWatchdog({
  input: process.stdin,
  output: (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  },
  done: () => process.exit(0),
});
