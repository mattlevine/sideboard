import { basename } from 'node:path';
import { app, ipcMain, Notification, powerMonitor, shell, type BrowserWindow } from 'electron';
import { cloudStackView, loadAppSettings, MacCloudAgent, remoteRelayUrl, setCloudWorkspaceCreator, setCloudLeadSend, getOrchestrator, setCloudGithubSetup, setCloudChatAdopter, setCloudChatLister, setMcpServerMacOnly, setConnectionMacOnly, isOptionalServiceId, setPhoneCloudEnroller, isSignInService, openCloudChat, retryCloudSend, discardCloudSend, cancelCloudSend, signInItemId, type MacCloudStatus, type TurnAnswer } from '@sideboard-ai/core';
import { holdRestartFor } from './app-menu';
import { notifyCloudRuns, registerCloudAutomationIpc } from './cloud-automation-ipc';

/**
 * The desktop's client role for a self-hosted cloud host
 * (docs/system/self-hosted-cloud.md §2.3, §9.4). Core's MacCloudAgent does the
 * work; this wires it to IPC, Needs you, and the phone's enrollment request.
 * It runs only when `sideboard cloud deploy` left ~/.sideboard/cloud/state.json.
 */
let agent: MacCloudAgent | null = null;
let notified = false;
let askedToCopy = false;
const toldUncontinued = new Set<string>();
let windowGetter: () => BrowserWindow | null = () => null;
let leadLeft = false;

/** A quit waits this long at most for an automation's files to reach the cloud host. */
const AUTOMATION_QUIT_MS = 5000;

/**
 * F11: a quit or a restart first stops what the watchdog fences and tells the
 * cloud host. F17: it also sends what changed in an automation's files. Null:
 * nothing to wait for.
 */
function leadBeforeQuit(reason: 'quit' | 'restart'): Promise<void> | null {
  const lead = agent?.mirror.lead;
  const automations = agent?.automations;
  const cloudRuns = agent?.cloudRuns;
  const fencing = lead?.fencing() === true;
  const firing = automations?.active() === true;
  const unsent = cloudRuns?.pending() === true;
  if (leadLeft || (!fencing && !firing && !unsent)) return null;
  leadLeft = true;
  const sent = unsent
    ? Promise.race([cloudRuns.flush().catch(() => undefined), new Promise((done) => setTimeout(done, AUTOMATION_QUIT_MS))])
    : null;
  // A pending stop goes first: told this Mac has stopped, the host could fire what was just deleted.
  const stopped = Promise.resolve(sent).then(() => automations?.quit(reason));
  return Promise.all([fencing ? lead!.quit(reason) : null, stopped]).then(() => undefined);
}

/** F11: the person typed a message here, which on a Mac cut off from its cloud means keep working here. */
export function typedInCheckout(worktreePath: string | null | undefined): void {
  if (worktreePath) agent?.mirror.lead.typed(worktreePath);
}

/** F11 (docs/system/self-hosted-cloud.md §25.3): sleep, wake, quit, restart, and "Continue without cloud work". */
function registerLead(): void {
  powerMonitor.on('suspend', () => {
    void Promise.all([agent?.mirror.lead.sleep(), agent?.automations.sleep()]);
    void agent?.cloudRuns.flush().catch(() => undefined);
  });
  powerMonitor.on('resume', () => {
    agent?.cloudRuns.wake();
    void Promise.all([agent?.mirror.lead.wake(), agent?.automations.wake()]);
  });
  app.on('before-quit', (event) => {
    const left = leadBeforeQuit('quit');
    if (!left) return;
    event.preventDefault();
    void left.finally(() => app.quit());
  });
  holdRestartFor(() => leadBeforeQuit('restart'));
  ipcMain.handle('keepWorkingHere', (_e, path: unknown) => agent?.mirror.lead.keep(String(path)) ?? false);
  ipcMain.handle('moveHereNow', (_e, path: unknown) => agent?.mirror.lead.takeBack(String(path)));
  ipcMain.handle('releaseReturned', (_e, path: unknown) => agent?.mirror.lead.release(String(path)));
  ipcMain.handle('dismissReturned', (_e, path: unknown) => agent?.mirror.lead.dismiss(String(path)));
}

function start(getWindow: () => BrowserWindow | null): void {
  agent?.stop();
  const settings = loadAppSettings().integrations;
  const token = settings.remoteAccountToken?.trim() ?? '';
  agent = new MacCloudAgent({
    relayUrl: remoteRelayUrl(settings.remoteRelayUrl),
    accountToken: token,
    // An MCP server's cloud sign-in (a second grant, §6.2) opens in the system browser.
    openUrl: (url: string) => shell.openExternal(url),
    onChange: (status: MacCloudStatus) => {
      getWindow()?.webContents.send('cloud:changed', status);
      notifyCloudRuns(agent);
      // §23: told once, even if Needs you is never opened.
      if (status.mcpShare.notice && Notification.isSupported() && agent?.mcp.claimNotification()) {
        new Notification({ title: 'Your MCP servers are shared with your cloud', body: 'See Needs you to keep any on this Mac only.' }).show();
      }
      // §28: the same, for the connected Vercel and Supabase tokens.
      if (status.connections.notice && Notification.isSupported() && agent?.connections.claimNotification()) {
        new Notification({ title: status.connections.title, body: 'Nothing is sent until you press Got it in Needs you, where you can keep one on this Mac only.' }).show();
      }
      // F11: an approved host takes nothing over until chats are copied to it.
      if (status.askToCopy && !askedToCopy && Notification.isSupported()) {
        askedToCopy = true;
        const idle = status.askToCopy === 'idle';
        new Notification({ title: idle ? 'Your cloud can start idle chats' : 'Your cloud can’t take over yet', body: idle ? 'See Needs you to allow it.' : 'See Needs you to start copying your chats to it.' }).show();
      }
      // F12: an agent turned copying on, on the person's card: what goes and how to stop it, said once.
      if (status.copyingNotice && Notification.isSupported() && agent?.mirror.claimNotice()) {
        new Notification({ title: 'Your chats are now copied to your cloud', body: 'See Needs you for what goes and how to stop it.' }).show();
      }
      // F11: a takeover that was given back is also a banner, but only until the app restarts or a turn starts there.
      for (const lead of status.lead ?? []) {
        const key = `${lead.path}:${lead.why}`;
        if (!lead.failed || toldUncontinued.has(key) || !Notification.isSupported()) continue;
        toldUncontinued.add(key);
        new Notification({ title: `Your cloud couldn’t continue ${basename(lead.path)}`, body: `${lead.why}. It is still with this Mac.` }).show();
      }
      if (status.view.kind === 'approve' && !notified && Notification.isSupported()) {
        notified = true;
        new Notification({ title: 'Approve your cloud host', body: `Code ${status.view.code}. Approve it in Needs you if it matches deploy.` }).show();
      }
    },
  });
  setPhoneCloudEnroller((publicKey, label) => agent!.enrollPhone(publicKey, label));
  // The Lead's create_workspace host:"cloud" and the phone's New workspace on this Mac end here (§9.4).
  setCloudWorkspaceCreator((spec, opts) => agent!.createWorkspace(spec, opts));
  // F11: a cloud worker wakes its Lead as a Mac worker does.
  setCloudLeadSend((threadId, prompt, opts) => getOrchestrator().send(threadId, prompt, opts));
  // S4: the Lead's get_cloud_github and set_up_cloud_github; the person approves in the browser.
  setCloudGithubSetup({ status: (input) => agent!.github.status(input), setUp: (input) => agent!.github.setUp(input) });
  // S3b (§17.3): the Lead's adopt_chat ends here too.
  setCloudChatAdopter((input) => agent!.assistants.adoptChat(input));
  setCloudChatLister(() => agent!.assistants.chats());
  // F17: before anything is armed, so a catch-up at launch already asks the cloud.
  agent.automations.start();
  void agent.start();
  void agent.mirror.lead.start();
}

/** §23: the Mac's own Connect succeeded, so the cloud's sign-in starts at once. */
export function shareConnectedMcpServer(id: string): void {
  void agent?.mcp.connected(id).catch(() => undefined);
}

/** §23: a server turned back on signs in again for the cloud where it must. */
export function shareEnabledMcpServer(id: string): void {
  void agent?.mcp.turnedOn(id).catch(() => undefined);
}

/** §23: the This Mac only switch. On is stored before this returns; off first counts removals made elsewhere. */
export function setCloudMcpMacOnly(id: string, macOnly: boolean): void {
  if (agent) void agent.mcp.setMacOnly(id, macOnly).catch(() => undefined);
  else setMcpServerMacOnly(id, macOnly);
}

/** The Lead's card turned copying on or off (lead-settings.ts). */
export function cloudCopyingChanged(): void {
  agent?.mirror.changedElsewhere();
}

export function registerCloudClientIpc(getWindow: () => BrowserWindow | null): void {
  windowGetter = getWindow;
  app.on('will-quit', () => agent?.signIn.quit());
  ipcMain.handle('openCloudChat', (_e, id: unknown) => openCloudChat(String(id)));
  ipcMain.handle('settleCloudSend', async (_e, id: unknown, opId: unknown, what: unknown) => {
    if (what === 'retry') await retryCloudSend(String(id), String(opId));
    else if (what === 'cancel') cancelCloudSend(String(id), String(opId));
    else discardCloudSend(String(id), String(opId));
  });
  ipcMain.handle('getCloudStatus', () => agent?.status() ?? null);
  ipcMain.handle('listCloudCandidates', () => agent?.candidates() ?? []);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
  ipcMain.handle('approveCloudHost', (_e, ids: unknown, cloudOnly: unknown) =>
    agent ? agent.approve(strings(ids), strings(cloudOnly)) : { ok: false, message: 'No cloud host on this Mac.' },
  );
  ipcMain.handle('answerCloudMcpAsk', (_e, askId: string, decision: string) =>
    agent && (decision === 'allow' || decision === 'deny')
      ? agent.answerAsk(String(askId), decision)
      : { ok: false, message: 'No cloud host on this Mac.' },
  );
  // S3b: Settings → Cloud → Assistants. Assistants' consent, merge and archive are answered on the phone.
  const none = { ok: false, message: 'No cloud host on this Mac.' };
  ipcMain.handle('getCloudAssistants', () => (agent ? agent.assistants.view() : null));
  ipcMain.handle('setCloudAssistants', (_e, change: unknown) => {
    const c = (change ?? {}) as Record<string, unknown>;
    const clean = {
      ...(typeof c.on === 'boolean' ? { on: c.on } : {}),
      ...(Array.isArray(c.projects) ? { projects: strings(c.projects) } : {}),
      ...(typeof c.dailyCreates === 'number' ? { dailyCreates: c.dailyCreates } : {}),
    };
    return agent ? agent.assistants.set(clean) : none;
  });
  ipcMain.handle('revokeCloudAssistant', (_e, grantId: unknown) => (agent ? agent.assistants.revoke(String(grantId)) : 'not-recorded'));
  // SL2: Settings → Cloud → your subscriptions. The token is passed to the cloud host and kept nowhere here.
  ipcMain.handle('getCloudSignIns', () => (agent ? agent.signIn.view().catch(() => null) : null));
  ipcMain.handle('addCloudClaudeSignIn', (_e, token: unknown) => (agent && typeof token === 'string' ? agent.signIn.addClaude(token) : none));
  ipcMain.handle('addCloudCodexSignIn', () => (agent ? agent.signIn.addCodex() : none));
  ipcMain.handle('cancelCloudCodexSignIn', () => agent?.signIn.cancelCodex());
  ipcMain.handle('addCloudCodexDeviceCode', () => (agent ? agent.signIn.deviceCode() : none));
  ipcMain.handle('revokeCloudSignIn', (_e, service: unknown, version: unknown) =>
    agent && isSignInService(service) ? agent.revoke(signInItemId(service), Number(version)) : 'not-recorded',
  );
  // S4: Settings → Cloud → GitHub. GitHub's pages open in the browser; the app's key is made for the cloud host and stays there.
  ipcMain.handle('getCloudGithubApp', () => (agent ? agent.github.read().catch(() => null) : null));
  ipcMain.handle('createCloudGithubApp', (_e, owner: unknown) => (agent ? agent.github.create(typeof owner === 'string' ? owner : undefined) : none));
  ipcMain.handle('removeCloudGithubApp', (_e, owner: unknown) => (agent && typeof owner === 'string' ? agent.github.remove(owner) : none));
  ipcMain.handle('shareCloudMcp', (_e, id: unknown) => void agent?.mcp.share(String(id)).catch(() => undefined));
  ipcMain.handle('skipCloudMcpSignIn', (_e, id: unknown) => agent?.mcp.skip(String(id)));
  ipcMain.handle('ackCloudMcpNotice', () => agent?.mcp.ackNotice());
  ipcMain.handle('setCloudConnectionMacOnly', (_e, service: unknown, macOnly: unknown) => {
    if (!isOptionalServiceId(service)) return;
    if (agent) return agent.connections.setMacOnly(service, macOnly === true);
    setConnectionMacOnly(service, macOnly === true);
  });
  ipcMain.handle('shareCloudConnection', (_e, service: unknown) => (isOptionalServiceId(service) ? agent?.connections.share(service).catch(() => undefined) : undefined));
  ipcMain.handle('ackCloudConnectionsNotice', () => agent?.connections.ackNotice());
  ipcMain.handle('getCloudMcpPolicy', () => (agent ? agent.mcpPolicy().catch(() => null) : null));
  // The agent checks `confirmed` against the host's current policy; a call without it is refused, never applied.
  ipcMain.handle('setCloudMcpPolicy', (_e, change: unknown, confirmed: unknown) =>
    agent
      ? agent.setMcpPolicy(change as Parameters<MacCloudAgent['setMcpPolicy']>[0], confirmed as Parameters<MacCloudAgent['setMcpPolicy']>[1])
      : { ok: false, message: 'No cloud host on this Mac.' },
  );
  ipcMain.handle('listCloudClients', () => agent?.clients() ?? []);
  ipcMain.handle('removeCloudClient', (_e, publicKey: string) => agent?.removeClient(String(publicKey)));
  ipcMain.handle('listCloudSecrets', () => agent?.cloudSecrets() ?? []);
  // Asked after a Revoke: it resolves once every workspace has answered, or been stopped for not answering.
  ipcMain.handle('getCloudRevokeNote', (_e, id: unknown, version: unknown) => agent?.signIn.revokeNote(String(id), Number(version)).catch(() => '') ?? '');
  ipcMain.handle('revokeCloudSecret', (_e, id: string, version: number) => (agent ? agent.revoke(String(id), Number(version)) : 'not-recorded'));
  // F12: nothing is copied to the cloud host until the person starts it here, after reading what goes.
  ipcMain.handle('getCloudMirror', () => agent?.mirror.view() ?? null);
  ipcMain.handle('setCloudMirror', (_e, change: unknown) => {
    const c = (change ?? {}) as { start?: unknown; stop?: unknown; keep?: { path?: unknown; kept?: unknown }; seen?: unknown; noticed?: unknown; idle?: unknown };
    agent?.mirror.change({
      ...(c.start === true ? { start: true } : {}),
      ...(c.stop === true ? { stop: true } : {}),
      ...(c.noticed === true ? { noticed: true } : {}),
      ...(typeof c.idle === 'boolean' ? { idle: c.idle } : {}),
      ...(typeof c.keep?.path === 'string' ? { keep: { path: c.keep.path, kept: c.keep.kept === true } } : {}),
      ...(Array.isArray(c.seen) ? { seen: c.seen.filter((p): p is string => typeof p === 'string') } : {}),
    });
    return agent?.mirror.view() ?? null;
  });
  ipcMain.handle('getCloudStack', () => cloudStackView());
  ipcMain.handle('lockMyCloud', () => (agent ? agent.lockMyCloud() : null));
  ipcMain.handle('listCloudRows', () => agent?.cloudRows() ?? []);
  ipcMain.handle('answerCloudAsk', (_e, ws: unknown, chat: unknown, ask: unknown, answer: unknown) =>
    agent ? agent.answerCloudAsk(String(ws), String(chat), String(ask), answer && typeof answer === 'object' ? (answer as TurnAnswer) : String(answer)) : { ok: false, reason: 'No cloud host on this Mac.' },
  );
  ipcMain.handle('readCloudShown', (_e, ws: unknown, chat: unknown, want: unknown) => {
    const ids = (want ?? {}) as { docs?: unknown; notes?: unknown };
    return agent ? agent.docs.shown(String(ws), String(chat), { docs: strings(ids.docs), notes: strings(ids.notes) }) : { ok: false, reason: 'No cloud host on this Mac.' };
  });
  ipcMain.handle('decideCloudQueued', (_e, id: unknown, send: unknown) =>
    agent ? agent.mirror.queue.decide(String(id), send === true) : { ok: false, message: 'No cloud host on this Mac.' },
  );
  const noHost = { ok: false, message: 'No cloud host on this Mac.' };
  // C5: a note a cloud agent left for this Mac starts only from this tap.
  ipcMain.handle('previewCloudNote', (_e, ws: unknown, note: unknown) => (agent ? agent.mirror.repo.previewNote(String(ws), String(note)) : null));
  ipcMain.handle('decideCloudNote', (_e, ws: unknown, note: unknown, action: unknown, seen: unknown) =>
    agent && (action === 'run' || action === 'setup' || action === 'dismiss') ? agent.mirror.repo.decideNote(String(ws), String(note), action, typeof seen === 'string' ? seen : undefined) : noHost,
  );
  ipcMain.handle('runCloudSetup', (_e, ws: unknown) => (agent ? agent.mirror.repo.runSetup(String(ws)) : noHost));
  ipcMain.handle('confirmCloudOnly', (_e, ids: unknown) => (agent ? agent.confirmCloudOnly(strings(ids)) : []));
  registerLead();
  registerCloudAutomationIpc(() => agent, getWindow);
  start(getWindow);
}

/** Relay or sign-in changed: reconnect the client role too. */
export function restartCloudClient(): void {
  if (agent) start(windowGetter);
}
