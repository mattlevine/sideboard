import { createInterface } from 'node:readline';
import chalk from 'chalk';
import type { ConnectorHost, ConnectorHostStatus } from '@sideboard-ai/core';

/** Run `wait` with terminal consent for assistant sign-ins, then stop listening. */
export async function withServeConsent(connector: ConnectorHost, wait: () => Promise<void>): Promise<void> {
  const stop = serveConnectorConsent(connector);
  try {
    await wait();
  } finally {
    stop();
  }
}

/**
 * `sideboard serve` hosts this Mac with no window, so the Assistants consent
 * card is the terminal: print each sign-in code and read `approve` / `deny`.
 * Returns a function that stops listening.
 */
export function serveConnectorConsent(connector: ConnectorHost): () => void {
  let shownUrl: string | null = null;
  let shownPublic: string | null = null;
  const seen = new Set<string>();
  const report = (status: ConnectorHostStatus) => {
    if (status.state === 'listening' && status.mcpUrl && status.mcpUrl !== shownUrl) {
      shownUrl = status.mcpUrl;
      console.log(`Assistants (MCP over HTTP): ${status.mcpUrl}`);
    }
    if (status.state === 'error' && status.error) console.error(chalk.yellow(`Assistants: ${status.error}`));
    if (status.edge.state === 'connected' && status.edge.url && status.edge.url !== shownPublic) {
      shownPublic = status.edge.url;
      console.log(`Assistants public address: ${status.edge.url}`);
    }
    if (status.edge.state === 'error' && status.edge.error) console.error(chalk.yellow(`Public address: ${status.edge.error}`));
    for (const p of status.pending) {
      if (seen.has(p.code)) continue;
      seen.add(p.code);
      console.log(
        chalk.cyan(`${p.clientName}${p.verified ? '' : ' (name not verified)'} wants to use Sideboard and will return to ${p.redirectHost}.`) +
          `\n  If the page shows ${chalk.bold(p.code)}, type: approve ${p.code}   (or: deny ${p.code})`,
      );
    }
  };
  report(connector.getStatus());
  const off = connector.onChange(report);
  if (!process.stdin.isTTY) return off;
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const [cmd, code] = line.trim().split(/\s+/);
    if (cmd === 'approve' && code) connector.approve(code.toUpperCase());
    else if (cmd === 'deny' && code) connector.deny(code.toUpperCase());
  });
  return () => {
    off();
    rl.close();
  };
}
