import { WebSocket } from 'ws';
import type { WebSocketLike } from './cloud-client.js';

/** The cloud client's socket on Node (desktop main, CLI, tests): `ws`, which speaks the WHATWG surface. */
export function openNodeSocket(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}
