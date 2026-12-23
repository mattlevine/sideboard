import { slackApi } from './api.js';

export const SLACK_APP_HOME_DOWNLOAD =
  'https://sideboard-downloads.t3.tigrisfiles.io/Sideboard-latest-arm64.dmg';
export const SLACK_APP_HOME_LANDING = 'https://www.sideboard.build/slack/';
export const SLACK_APP_HOME_PRIVACY = 'https://www.sideboard.build/privacy/';
export const SLACK_APP_HOME_SUPPORT = 'https://www.sideboard.build/support/';
export const SLACK_APP_HOME_SUPPORT_EMAIL = 'support@sideboard.build';

const heldCount = (n: number) => (n === 1 ? '1 message' : `${n} messages`);

/** A `stop` cleared what the relay was still keeping, with a Mac online to hear it. */
export function slackDroppedReply(count: number): string {
  return `Dropped the ${heldCount(count)} I was holding.`;
}

/**
 * Posted when a DM/@mention arrives with no Mac to take it. The relay holds it in
 * memory, so this promises a day at most and asks for a resend if nothing comes.
 */
export function slackHeldReply(
  opts: { label?: string; waiting?: number; cancelled?: number } = {},
): string {
  const forMac = opts.label ? ` for your Mac named “${opts.label}”` : '';
  const whenBack = opts.label ? 'that Mac comes back' : 'a Mac comes back';
  if (opts.cancelled) {
    return `${slackDroppedReply(opts.cancelled)} I’ll pass \`stop\` on when ${whenBack}.`;
  }
  if ((opts.waiting ?? 1) > 1) {
    return `Holding this too${forMac} (${opts.waiting} waiting). It runs when ${whenBack}, within 24 hours.`;
  }
  return [
    `No Sideboard Mac is online for your Slack user. I’m holding this message${forMac} and will run it when ${whenBack}.`,
    'I keep it for up to 24 hours, then drop it. If you get no reply, send it again.',
    'Open Sideboard → Settings → Remote and wait for Relay connected.',
    'Keep the Mac awake (Settings → Advanced → Caffeinate while Slack Listen is on).',
    '',
    `Download: ${SLACK_APP_HOME_LANDING}`,
    `Support: ${SLACK_APP_HOME_SUPPORT_EMAIL}`,
  ].join('\n');
}

export const SLACK_NO_MAC_ONLINE_REPLY = slackHeldReply();

/** The per-person cap (`SLACK_HELD_MAX_PER_USER`) was already reached. */
export const SLACK_HELD_FULL_REPLY =
  'Not held: I’m already holding 20 messages for you, the most I keep. Send this one again after a Mac reconnects.';

export interface SlackAppHomeViewOpts {
  online?: boolean;
  deviceLabel?: string;
}

export function slackAppHomeView(opts?: SlackAppHomeViewOpts): {
  type: 'home';
  blocks: Array<Record<string, unknown>>;
} {
  const online = Boolean(opts?.online);
  const label = opts?.deviceLabel?.trim();
  const status = online
    ? label
      ? `Your Mac *${label}* is connected. DM @Sideboard (or \`@Sideboard ${label.toLowerCase()}: …\` in a channel) to talk to it.`
      : 'Your Mac is connected. DM @Sideboard to talk to it.'
    : [
        'Agents run on *your Mac*, not in Slack’s cloud. The relay only carries message text — not repos, secrets, or a downloadable shell script.',
        '',
        '*First run*',
        '1. Download Sideboard for Apple Silicon and keep it open.',
        '2. Settings → Collaboration → Add via browser. Name this Mac on Settings → Remote (`Work`, `Personal`, …).',
        '3. Wait until status shows Relay connected, then DM @Sideboard.',
      ].join('\n');

  return {
    type: 'home',
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: 'Sideboard', emoji: true },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: status },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Download for Mac', emoji: true },
            url: SLACK_APP_HOME_DOWNLOAD,
            action_id: 'sideboard_download_mac',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Setup guide', emoji: true },
            url: SLACK_APP_HOME_LANDING,
            action_id: 'sideboard_setup_guide',
          },
        ],
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            `Support: ${SLACK_APP_HOME_SUPPORT_EMAIL} · <${SLACK_APP_HOME_SUPPORT}|Support page> · <${SLACK_APP_HOME_PRIVACY}|Privacy>`,
            'Agents (Claude Code, Codex, OpenCode, Cursor) can be inaccurate — double-check replies. Slack text is not used to train Sideboard models; Sideboard does not host a model.',
          ].join('\n'),
        },
      },
    ],
  };
}

export async function publishSlackAppHome(opts: {
  token: string;
  userId: string;
  online?: boolean;
  deviceLabel?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const userId = opts.userId.trim();
  if (!userId) return;
  await slackApi(
    opts.token,
    'views.publish',
    {
      user_id: userId,
      view: JSON.stringify(slackAppHomeView(opts)),
    },
    opts.fetchImpl,
  );
}
