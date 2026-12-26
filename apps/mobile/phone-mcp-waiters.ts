/** In-flight phone MCP App requests. One map for every chat and WebView. */

export type PhoneMcpWaiterReply = {
  op?: string;
  reqId?: string;
  view?: unknown;
  result?: unknown;
  error?: string;
};

/** Sent to the card when the Mac never answered (timeout or dropped link). */
export const PHONE_MCP_NO_REPLY = 'Sideboard on the Mac did not answer in time.';

/**
 * The card's JSON-RPC answer for a Mac reply. No reply (timeout, dropped
 * relay) is an error: an empty success makes a card such as Scholar's render
 * an empty view.
 */
export function phoneMcpRpcAnswer(
  reply: PhoneMcpWaiterReply | null,
): { result?: unknown; error?: string } {
  if (!reply) return { error: PHONE_MCP_NO_REPLY };
  return reply.error ? { error: reply.error } : { result: reply.result };
}

const waiters = new Map<string, (reply: PhoneMcpWaiterReply) => void>();
let seq = 0;

/** Unique on the wire. JSON-RPC ids restart at 1 in every app, so they must not be the key. */
export function nextPhoneMcpReqId(): string {
  seq += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `r${seq.toString(36)}${rand}`.slice(0, 40);
}

export function deliverPhoneMcpWaiter(control: { op?: string; reqId?: string } & PhoneMcpWaiterReply): boolean {
  if (
    control.op !== 'mcp-ui' &&
    control.op !== 'mcp-ui-call' &&
    control.op !== 'mcp-ui-read' &&
    control.op !== 'mcp-ui-context' &&
    control.op !== 'mcp-ui-message'
  ) {
    return false;
  }
  const reqId = control.reqId;
  const wait = reqId ? waiters.get(reqId) : undefined;
  if (wait && reqId) {
    waiters.delete(reqId);
    wait(control);
  }
  return true;
}

export function askPhoneMcp(
  send: (payload: object) => void,
  payload: { reqId: string; [key: string]: unknown },
  timeoutMs = 20_000,
): Promise<PhoneMcpWaiterReply | null> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const waiter = (reply: PhoneMcpWaiterReply) => {
      clearTimeout(timer);
      resolve(reply);
    };
    timer = setTimeout(() => {
      if (waiters.get(payload.reqId) === waiter) waiters.delete(payload.reqId);
      resolve(null);
    }, timeoutMs);
    waiters.set(payload.reqId, waiter);
    send(payload);
  });
}
