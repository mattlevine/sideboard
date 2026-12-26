import { homedir } from 'node:os';
import type { CloudClient } from './client/cloud-client.js';
import { revokeKills } from './client/client-flows.js';
import { revokeKillsText } from './client/client-state.js';
import { askForDeviceCode, readCloudSignIns, sendClaudeSignIn, sendCodexSignIn, signInBlocker, type SentSignIn } from './client/sign-in.js';
import { loginCodex, removeOpenCodexHomes, sweepCodexHomes, type CodexCli, type CodexLoginResult } from './codex-cli.js';
import { resolveAgentExecutable } from '../store/app-settings.js';

type Answer = { ok: boolean; message: string };

const NOT_DONE: Record<Exclude<CodexLoginResult, { ok: true }>['reason'], string> = {
  'not-installed': 'Codex is not installed on this Mac. Use a code instead.',
  cancelled: 'Sign-in cancelled.',
  failed: 'The sign-in did not finish. Try again, or use a code instead.',
  'not-kept': 'Your cloud host did not take the sign-in, so it was signed out again. Try once more.',
};

const UNCONFIRMED =
  'No answer from your cloud host, so the new sign-in was not signed out. If this page shows you signed in, it worked. If not, sign in again, and remove the spare one at chatgpt.com → Settings → Security.';
const STILL_LIVE = 'Signing the new sign-in out did not reach OpenAI: remove it at chatgpt.com → Settings → Security.';

/**
 * Settings → Cloud's sign-ins on the owner Mac (docs/system/self-hosted-cloud.md
 * §22.3, §24.2). Revoke is `MacCloudAgent.revoke`, as for any key.
 */
export function macSignIns(client: () => CloudClient | null, changed: () => void, codex: () => CodexCli = () => ({ bin: resolveAgentExecutable('codex'), env: { HOME: homedir() } })) {
  let login: AbortController | null = null;
  // A login left by a Sideboard that quit or was killed in the middle of one: signed out, then removed.
  void sweepCodexHomes(codex).catch(() => {});
  const after = async (result: Promise<Answer>): Promise<Answer> => {
    const answer = await result;
    changed();
    return answer;
  };
  return {
    view: () => readCloudSignIns(client()),
    /** What a Revoke the host has adds about workspaces, once known: any revoked key, not only a sign-in. */
    async revokeNote(secret: string, version: number): Promise<string> {
      const now = client();
      return now?.role ? revokeKillsText(await revokeKills(now, secret, version)) : '';
    },
    addClaude: (token: string) => after(sendClaudeSignIn(client(), token)),
    /**
     * `codex login` in a home made for it: the browser signs in, the login goes
     * to the cloud host and this Mac's copy is removed. Not this Mac's own login.
     */
    async addCodex(): Promise<Answer> {
      const blocker = signInBlocker(client());
      if (blocker) return { ok: false, message: blocker };
      login?.abort();
      const mine = new AbortController();
      login = mine;
      let sent: SentSignIn = { ok: false, message: NOT_DONE.failed };
      const result = await loginCodex(codex(), {
        mode: 'browser',
        signal: mine.signal,
        timeoutMs: 10 * 60_000,
        use: async (auth) => {
          sent = await sendCodexSignIn(client(), JSON.stringify(auth));
          // Never sign out a login the host may hold.
          return sent.ok || sent.unconfirmed === true;
        },
      }).catch((): CodexLoginResult => ({ ok: false, reason: 'failed' }));
      if (login === mine) login = null;
      changed();
      if (sent.unconfirmed) return { ok: false, message: UNCONFIRMED };
      if (result.ok) return { ok: true, message: sent.message };
      const said = result.reason === 'not-kept' ? sent.message : NOT_DONE[result.reason];
      return { ok: false, message: result.signedOut === false ? `${said} ${STILL_LIVE}` : said };
    },
    cancelCodex: (): void => login?.abort(),
    /** The app is quitting: a sign-in in progress is ended. A login it already saved is signed out at the next start. */
    quit: (): void => {
      login?.abort();
      removeOpenCodexHomes();
    },
    /** The fallback: the cloud host runs the device-code sign-in itself. */
    deviceCode: () => {
      login?.abort();
      return after(askForDeviceCode(client()));
    },
  };
}
