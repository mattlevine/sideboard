import {
  parseSlackRelayServerMessage,
  SLACK_RELAY_PING_INTERVAL_MS,
  SLACK_RELAY_PONG_TIMEOUT_MS,
  type SlackRelayClientMessage,
} from './relay-protocol.js';
import { resolveWebSocket, type SlackInboundMessage, type SlackWebSocketCtor } from './socket-mode.js';
import { lookupPreferPublicDns } from './public-dns.js';
import { systemCaTlsOptions } from '../http/system-ca.js';
import { WebSocket as WsWebSocket } from 'ws';

export interface SlackRelayRegisterWorkspace {
  teamId: string;
  /** Slack user who owns this Sideboard (OAuth authed_user). */
  userId: string;
  botToken: string;
  /** Slack user token. Omit when listenGrant is set. */
  userToken?: string;
  /** Relay grant for the OAuth user. Not a Slack API token. */
  listenGrant?: string;
}

export interface SlackRelayClientOptions {
  /** Full WebSocket URL including path, e.g. wss://relay.sideboard.build/slack/desktop */
  url: string;
  workspaces: SlackRelayRegisterWorkspace[];
  /** Stable per-Mac destination id. */
  deviceId: string;
  /** Human label shown in relay logs, e.g. Personal / Work. */
  deviceLabel?: string;
  signal?: AbortSignal;
  onEvent: (msg: SlackInboundMessage) => void | Promise<void>;
  /** Workspace removed the Slack app — drop local tokens for that team. */
  onUninstalled?: (teamId: string) => void;
  onLog?: (line: string) => void;
  WebSocketImpl?: SlackWebSocketCtor;
  /** Tests: override keepalive cadence. */
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  /** Tests: override the legacy-relay claim fallback delay. */
  claimFallbackMs?: number;
}

/** Handle an event anyway if a legacy relay never answers the claim. */
const CLAIM_FALLBACK_MS = 400;

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

function send(ws: { send(data: string): void }, msg: SlackRelayClientMessage): void {
  ws.send(JSON.stringify(msg));
}

/**
 * Slack desktop client: connect to the relay, register this Mac as a
 * destination for the OAuth Slack user, claim inbound events before handling.
 */
export async function runSlackRelayClient(opts: SlackRelayClientOptions): Promise<void> {
  const log = opts.onLog ?? (() => undefined);
  const Ws = opts.WebSocketImpl
    ? resolveWebSocket(opts.WebSocketImpl)
    : (class {
        constructor(url: string) {
          return new WsWebSocket(url, {
            lookup: lookupPreferPublicDns,
            ...systemCaTlsOptions(),
          });
        }
      } as unknown as SlackWebSocketCtor);
  const url = opts.url.trim();
  const deviceId = opts.deviceId.trim();
  if (!url) throw new Error('Relay URL is empty');
  if (!deviceId) throw new Error('Relay needs a deviceId for this Mac');
  if (
    opts.workspaces.length === 0 ||
    opts.workspaces.some(
      (ws) => !ws.botToken.trim() || !ws.userId.trim() || (!ws.userToken?.trim() && !ws.listenGrant?.trim()),
    )
  ) {
    throw new Error(
      'Relay needs Add via browser so this Mac can prove which Slack user it is.',
    );
  }

  let backoff = BACKOFF_START_MS;
  while (!opts.signal?.aborted) {
    let ws: InstanceType<SlackWebSocketCtor> | null = null;
    try {
      ws = new Ws(url);
      await connectSession(ws, opts, log);
      backoff = BACKOFF_START_MS;
    } catch (err) {
      if (opts.signal?.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'aborted') return;
      log(`relay error: ${msg}`);
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
    }
    if (opts.signal?.aborted) return;
    log(`relay reconnect in ${Math.round(backoff / 1000)}s`);
    try {
      await wait(backoff, opts.signal);
    } catch {
      return;
    }
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}

function connectSession(
  ws: InstanceType<SlackWebSocketCtor>,
  opts: SlackRelayClientOptions,
  log: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const pending = new Map<string, SlackInboundMessage>();
    /**
     * Legacy relays never answer claims, so unanswered claims fall back to
     * handling after a delay. Once this relay says it confirms claims (in
     * `registered`, ahead of any event) or answers one, trust claim
     * responses only — a late claim_denied must not race the fallback into
     * handling the same event on two Macs.
     */
    let relayAnswersClaims = false;
    const fallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const clearFallbackTimers = () => {
      for (const timer of fallbackTimers.values()) clearTimeout(timer);
      fallbackTimers.clear();
    };
    const markClaimsAnswered = () => {
      relayAnswersClaims = true;
      clearFallbackTimers();
    };
    const allowedUsers = new Set(
      opts.workspaces.map((w) => `${w.teamId.trim()}:${w.userId.trim()}`),
    );
    const pingMs = opts.pingIntervalMs ?? SLACK_RELAY_PING_INTERVAL_MS;
    const pongMs = opts.pongTimeoutMs ?? SLACK_RELAY_PONG_TIMEOUT_MS;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pongTimer: ReturnType<typeof setTimeout> | null = null;
    const stopKeepalive = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      pingTimer = null;
      pongTimer = null;
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      pending.clear();
      clearFallbackTimers();
      stopKeepalive();
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
      finish();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const armPongTimeout = () => {
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = setTimeout(() => {
        log('relay error: ping timeout');
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish(new Error('relay ping timeout'));
      }, pongMs);
    };
    const pingOnce = () => {
      try {
        send(ws, { type: 'ping' });
        armPongTimeout();
      } catch (err) {
        finish(err instanceof Error ? err : new Error('relay ping failed'));
      }
    };

    ws.addEventListener('open', () => {
      const label = opts.deviceLabel?.trim() || opts.deviceId.trim();
      log(`Relay connected · ${label}`);
      for (const wsInfo of opts.workspaces) {
        send(ws, {
          type: 'register',
          teamId: wsInfo.teamId,
          userId: wsInfo.userId,
          deviceId: opts.deviceId.trim(),
          deviceLabel: opts.deviceLabel?.trim() || undefined,
          botToken: wsInfo.botToken,
          confirmClaims: true,
          ...(wsInfo.userToken?.trim() ? { userToken: wsInfo.userToken.trim() } : {}),
          ...(wsInfo.listenGrant?.trim() ? { listenGrant: wsInfo.listenGrant.trim() } : {}),
        });
      }
      pingOnce();
      pingTimer = setInterval(pingOnce, pingMs);
    });
    ws.addEventListener('error', () => {
      finish(new Error('WebSocket error'));
    });
    ws.addEventListener('close', () => {
      finish();
    });
    ws.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
      const msg = parseSlackRelayServerMessage(raw);
      if (!msg) return;
      if (msg.type === 'pong') {
        if (pongTimer) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        return;
      }
      if (msg.type === 'error') {
        log(`relay error: ${msg.message}`);
        return;
      }
      if (msg.type === 'uninstalled') {
        log(`Slack app uninstalled · ${msg.teamId}`);
        opts.onUninstalled?.(msg.teamId);
        return;
      }
      if (msg.type === 'registered') {
        if (msg.confirmsClaims) markClaimsAnswered();
        log(
          msg.deviceId && msg.deviceId !== 'unknown'
            ? `Relay registered ${msg.teamId}/${msg.userId} · device ${msg.deviceId.slice(0, 8)}…`
            : `Relay registered ${msg.teamId}/${msg.userId}`,
        );
        return;
      }
      if (msg.type === 'event') {
        const key = `${msg.message.teamId.trim()}:${(msg.message.userId ?? '').trim()}`;
        if (!allowedUsers.has(key)) {
          log(`relay skip: event for ${key} not owned by this desktop`);
          return;
        }
        pending.set(msg.eventId, msg.message);
        send(ws, { type: 'claim', eventId: msg.eventId });
        // Older relays never answer claim_ok. Handle the event if no reply
        // arrives — but only until this relay proves it answers claims.
        if (!relayAnswersClaims) {
          const eventId = msg.eventId;
          const timer = setTimeout(() => {
            fallbackTimers.delete(eventId);
            const inbound = pending.get(eventId);
            if (!inbound) return;
            pending.delete(eventId);
            void Promise.resolve(opts.onEvent(inbound)).catch((err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              log(`event error: ${errMsg}`);
            });
          }, opts.claimFallbackMs ?? CLAIM_FALLBACK_MS);
          fallbackTimers.set(eventId, timer);
        }
        return;
      }
      if (msg.type === 'claim_denied') {
        markClaimsAnswered();
        pending.delete(msg.eventId);
        return;
      }
      if (msg.type === 'claim_ok') {
        markClaimsAnswered();
        const inbound = pending.get(msg.eventId);
        pending.delete(msg.eventId);
        if (!inbound) return;
        void Promise.resolve(opts.onEvent(inbound)).catch((err) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          log(`event error: ${errMsg}`);
        });
      }
    });
  });
}
