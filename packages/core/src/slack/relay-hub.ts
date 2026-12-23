import { slackApi, type SlackAuthTest } from './api.js';
import type { SlackInboundMessage } from './socket-mode.js';
import { parseSlackDeviceDestination, SlackRelayDelivery } from './relay-delivery.js';
import type { SlackHeldMessage } from './relay-held.js';
import {
  slackRelaySessionKey,
  slackRelayUserKey,
  type SlackRelayClientMessage,
  type SlackRelayServerMessage,
} from './relay-protocol.js';
import { publishSlackAppHome } from './app-home.js';

export interface SlackRelaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SlackRelaySession {
  id: string;
  teamId: string;
  userId: string;
  deviceId: string;
  deviceLabel: string;
  botToken: string;
  socket: SlackRelaySocket;
  connectedAt: number;
}

export interface SlackRelayHubOptions {
  fetchImpl?: typeof fetch;
  /** Inject auth.test for tests. */
  authTest?: (token: string) => Promise<Pick<SlackAuthTest, 'team_id' | 'user_id' | 'ok'>>;
  onLog?: (line: string) => void;
  /** Tests: override how long an offered event may go unclaimed. */
  claimTimeoutMs?: number;
}

/**
 * In-memory registry of desktop sessions keyed by team + Slack user + device.
 * Personal and Work Macs can both stay online. Inbound events fan out to the
 * matching destination(s); the first device to claim handles the turn. With no
 * Mac to take it, a message is held in memory until one registers (relay-delivery).
 */
export class SlackRelayHub {
  private readonly sessions = new Map<string, SlackRelaySession>();
  /** One Mac registers every connected workspace over the same socket. */
  private readonly bySocket = new Map<SlackRelaySocket, Set<string>>();
  /** Workspace bot tokens for App Home + "holding this" replies (in-memory). */
  private readonly botByTeam = new Map<string, string>();
  private seq = 0;
  private readonly delivery: SlackRelayDelivery;
  private readonly fetchImpl?: typeof fetch;
  private readonly authTest: (
    token: string,
  ) => Promise<Pick<SlackAuthTest, 'team_id' | 'user_id' | 'ok'>>;
  private readonly log: (line: string) => void;
  private guardBotUser: ((teamId: string, botUserId: string) => string | null) | null = null;
  private onBotAccepted: ((teamId: string, botToken: string, botUserId: string) => void) | null =
    null;
  private verifyListenGrant: ((teamId: string, userId: string, grant: string) => boolean) | null =
    null;

  constructor(opts: SlackRelayHubOptions = {}) {
    this.fetchImpl = opts.fetchImpl;
    this.log = opts.onLog ?? (() => undefined);
    this.delivery = new SlackRelayDelivery(
      {
        socketFor: (key) => this.sessions.get(key)?.socket,
        sessionsForUser: (teamId, userId) => this.sessionsForUser(teamId, userId),
        send: (socket, msg) => this.send(socket, msg),
        reply: (message, text) => void this.replyInSlack(message, text),
        release: (socket) => this.releaseUnresponsive(socket),
        log: (line) => this.log(line),
      },
      opts.claimTimeoutMs,
    );
    this.authTest =
      opts.authTest ??
      (async (token) =>
        slackApi<SlackAuthTest>(token, 'auth.test', undefined, this.fetchImpl));
  }

  /**
   * Company apps reject a bot user that is not the one stored for that team,
   * then persist a matching bot token. The baked app leaves both unset.
   */
  setBotHooks(hooks: {
    guardBotUser?: (teamId: string, botUserId: string) => string | null;
    onBotAccepted?: (teamId: string, botToken: string, botUserId: string) => void;
  }): void {
    this.guardBotUser = hooks.guardBotUser ?? null;
    this.onBotAccepted = hooks.onBotAccepted ?? null;
  }

  /** Accept a relay listen grant in place of a Slack user token. */
  setListenGrantVerifier(
    verify: ((teamId: string, userId: string, grant: string) => boolean) | null,
  ): void {
    this.verifyListenGrant = verify;
  }

  sessionFor(teamId: string, userId: string, deviceId: string): SlackRelaySession | null {
    return this.sessions.get(slackRelaySessionKey(teamId, userId, deviceId)) ?? null;
  }

  sessionsForUser(teamId: string, userId: string): SlackRelaySession[] {
    const t = teamId.trim();
    const u = userId.trim();
    return [...this.sessions.values()].filter((s) => s.teamId === t && s.userId === u);
  }

  listSessions(): SlackRelaySession[] {
    return [...this.sessions.values()];
  }

  detachSocket(socket: SlackRelaySocket): void {
    this.delivery.holdAll(this.dropSocket(socket));
  }

  private releaseUnresponsive(socket: SlackRelaySocket): SlackHeldMessage[] {
    try {
      socket.close(4002, 'unresponsive');
    } catch {
      // ignore
    }
    return this.dropSocket(socket);
  }

  /** Forget a socket's sessions; returns the events no other Mac can still claim. */
  private dropSocket(socket: SlackRelaySocket): SlackHeldMessage[] {
    const keys = this.bySocket.get(socket);
    this.bySocket.delete(socket);
    for (const key of keys ?? []) {
      if (this.sessions.get(key)?.socket !== socket) continue;
      this.sessions.delete(key);
      this.log(`desktop disconnected ${key}`);
    }
    return this.delivery.takeOrphaned();
  }

  async handleClientMessage(
    socket: SlackRelaySocket,
    msg: SlackRelayClientMessage,
  ): Promise<void> {
    if (msg.type === 'ping') {
      this.send(socket, { type: 'pong' });
      return;
    }
    if (msg.type === 'claim') {
      this.handleClaim(socket, msg.eventId);
      return;
    }
    if (msg.type === 'register') {
      await this.register(
        socket,
        msg.teamId,
        msg.userId,
        msg.deviceId,
        msg.deviceLabel,
        msg.botToken,
        msg.userToken ?? '',
        msg.listenGrant,
        msg.confirmClaims,
      );
    }
  }

  async register(
    socket: SlackRelaySocket,
    teamId: string,
    userId: string,
    deviceId: string,
    deviceLabel: string | undefined,
    botToken: string,
    userToken: string,
    listenGrant?: string,
    confirmClaims?: boolean,
  ): Promise<void> {
    const claimedTeam = teamId.trim();
    const claimedUser = userId.trim();
    const claimedDevice = deviceId.trim();
    const label = (deviceLabel?.trim() || claimedDevice).slice(0, 64);
    const bot = botToken.trim();
    const user = userToken.trim();
    const grant = listenGrant?.trim() ?? '';
    let botUserId = '';
    if (!claimedTeam || !claimedUser || !claimedDevice || !bot || (!user && !grant)) {
      this.send(socket, {
        type: 'error',
        message: 'register needs teamId, userId, deviceId, botToken, and a user token or listen grant',
      });
      return;
    }

    try {
      let proved = false;
      if (user) {
        try {
          const userAuth = await this.authTest(user);
          const userTeam = userAuth.team_id?.trim();
          const userAuthId = userAuth.user_id?.trim();
          if (!userTeam || !userAuthId) {
            if (!grant) {
              this.send(socket, {
                type: 'error',
                message: 'user token auth.test did not return team_id/user_id',
              });
              return;
            }
          } else if (userTeam !== claimedTeam || userAuthId !== claimedUser) {
            this.send(socket, {
              type: 'error',
              message: `User token identity ${userTeam}/${userAuthId} does not match claimed ${claimedTeam}/${claimedUser}`,
            });
            this.log(
              `register rejected: claimed ${claimedTeam}/${claimedUser} user-token ${userTeam}/${userAuthId}`,
            );
            return;
          } else {
            proved = true;
          }
        } catch (err) {
          if (!grant) throw err;
        }
      }
      if (!proved && !this.verifyListenGrant?.(claimedTeam, claimedUser, grant)) {
        this.send(socket, { type: 'error', message: 'listen grant was rejected' });
        this.log(`register rejected: ${claimedTeam}/${claimedUser} listen grant`);
        return;
      }

      const botAuth = await this.authTest(bot);
      const botTeam = botAuth.team_id?.trim();
      if (!botTeam) {
        this.send(socket, {
          type: 'error',
          message: 'bot token auth.test did not return team_id',
        });
        return;
      }
      if (botTeam !== claimedTeam) {
        this.send(socket, {
          type: 'error',
          message: `Bot token team_id ${botTeam} does not match claimed ${claimedTeam}`,
        });
        this.log(`register rejected: claimed team ${claimedTeam} bot ${botTeam}`);
        return;
      }
      botUserId = botAuth.user_id?.trim() ?? '';
      if (this.guardBotUser) {
        if (!botUserId) {
          this.send(socket, {
            type: 'error',
            message: 'bot token auth.test did not return user_id',
          });
          return;
        }
        const guard = this.guardBotUser(claimedTeam, botUserId);
        if (guard) {
          this.send(socket, { type: 'error', message: guard });
          this.log(`register rejected: ${claimedTeam} bot user ${botUserId}`);
          return;
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.send(socket, { type: 'error', message: `auth.test failed: ${errMsg}` });
      return;
    }

    const key = slackRelaySessionKey(claimedTeam, claimedUser, claimedDevice);
    const prev = this.sessions.get(key);
    if (prev && prev.socket !== socket) {
      try {
        prev.socket.close(4000, 'replaced');
      } catch {
        // ignore
      }
      this.bySocket.get(prev.socket)?.delete(key);
    }

    const session: SlackRelaySession = {
      id: `s${++this.seq}`,
      teamId: claimedTeam,
      userId: claimedUser,
      deviceId: claimedDevice,
      deviceLabel: label,
      botToken: bot,
      socket,
      connectedAt: Date.now(),
    };
    this.sessions.set(key, session);
    this.bySocket.set(socket, (this.bySocket.get(socket) ?? new Set()).add(key));
    this.rememberBot(claimedTeam, bot);
    if (botUserId) this.onBotAccepted?.(claimedTeam, bot, botUserId);
    this.send(socket, {
      type: 'registered',
      teamId: claimedTeam,
      userId: claimedUser,
      deviceId: claimedDevice,
      ...(confirmClaims ? { confirmsClaims: true } : {}),
    });
    this.log(`desktop registered ${key} (${label})`);
    this.delivery.holdAll(this.delivery.takeOrphaned());
    this.delivery.deliverHeld(session);
    void this.handleAppHomeOpened(claimedTeam, claimedUser);
  }

  /**
   * Fan-out an inbound event to matching device(s) for that Slack user, or hold
   * it when they have none online.
   * Optional leading `Personal:` / `Work:` selects by device label.
   * Desktops must claim; first claim wins.
   */
  routeEvent(message: SlackInboundMessage): boolean {
    const userId = message.userId?.trim();
    if (!userId) {
      this.log(`skip event ${message.ts}: missing user id`);
      return false;
    }
    const received = this.delivery.receive(message);
    if (!received) {
      this.log(`skip replayed event ${message.ts}`);
      return false;
    }
    const online = this.sessionsForUser(message.teamId, userId);
    if (online.length === 0) {
      this.log(`no desktop for ${slackRelayUserKey(message.teamId, userId)} — hold`);
      this.delivery.holdAll([received]);
      return false;
    }

    this.delivery.announceDropped(received);
    const { label } = parseSlackDeviceDestination(message.text);
    const needle = label?.toLowerCase();
    const targets = needle ? online.filter((s) => s.deviceLabel.toLowerCase() === needle) : online;
    if (targets.length === 0) {
      this.log(
        `no device labeled "${label}" for ${slackRelayUserKey(message.teamId, userId)} — skip (online: ${online.map((s) => s.deviceLabel).join(', ')})`,
      );
      return false;
    }
    this.delivery.offer(targets, received, false);
    return true;
  }

  private handleClaim(socket: SlackRelaySocket, eventId: string): void {
    const keys = this.bySocket.get(socket);
    if (!keys?.size) {
      this.send(socket, { type: 'error', message: 'claim before register' });
      return;
    }
    this.delivery.claim(socket, keys, eventId);
  }

  rememberBot(teamId: string, botToken: string): void {
    const t = teamId.trim();
    const tok = botToken.trim();
    if (t && tok) this.botByTeam.set(t, tok);
  }

  botTokenFor(teamId: string): string | null {
    const t = teamId.trim();
    const remembered = this.botByTeam.get(t)?.trim();
    if (remembered) return remembered;
    for (const session of this.sessions.values()) {
      if (session.teamId === t && session.botToken.trim()) return session.botToken.trim();
    }
    return null;
  }

  uninstallTeam(teamId: string): void {
    const t = teamId.trim();
    if (!t) return;
    this.botByTeam.delete(t);
    this.delivery.dropTeam(t);
    for (const session of [...this.sessions.values()]) {
      if (session.teamId !== t) continue;
      this.send(session.socket, { type: 'uninstalled', teamId: t });
      try {
        session.socket.close(4001, 'uninstalled');
      } catch {
        // ignore
      }
      this.detachSocket(session.socket);
    }
    this.log(`uninstalled ${t}`);
  }

  async handleAppHomeOpened(teamId: string, userId: string): Promise<void> {
    const token = this.botTokenFor(teamId);
    const fetchImpl = this.fetchImpl;
    const uid = userId.trim();
    if (!token || !fetchImpl || !uid) return;
    const sessions = this.sessionsForUser(teamId, uid);
    try {
      await publishSlackAppHome({
        token,
        userId: uid,
        online: sessions.length > 0,
        deviceLabel: sessions[0]?.deviceLabel,
        fetchImpl,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log(`app home publish failed: ${errMsg}`);
    }
  }

  private async replyInSlack(message: SlackInboundMessage, text: string): Promise<void> {
    const token = this.botTokenFor(message.teamId);
    const fetchImpl = this.fetchImpl;
    if (!token || !fetchImpl) return;
    try {
      await slackApi(
        token,
        'chat.postMessage',
        {
          channel: message.channelId,
          text,
          thread_ts:
            message.kind === 'mention' ? message.threadTs || message.ts : undefined,
        },
        fetchImpl,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log(`held reply failed: ${errMsg}`);
    }
  }

  private send(socket: SlackRelaySocket, msg: SlackRelayServerMessage): void {
    try {
      socket.send(JSON.stringify(msg));
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log(`send error: ${errMsg}`);
    }
  }
}
