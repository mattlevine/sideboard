"""Seed the per-worktree dev store with the marketing-site story (site/board.png,
site/desktop.png, site/org-chart.png, site/lead.png, site/phone/*.png): the Lead
(role, memory, a brief) at the top, two orchestrators under it and a sub-orchestrator,
and nine sideboard workspaces across every Board column; the Phone orchestrator
waits on a question.

Every chat is idle or blocked, except one `running` chat whose agentPid is a
detached `sleep` (printed as `keeper`), so the dev app starts no agent.
Worktrees are throwaway `git init` folders under seed/mkt (not the real
repo), and PR URLs point at a repo that does not exist so no poll rewrites them.

Usage: python3 marketing-seed.py <worktree>   (moves the current threads to
.context/.sideboard/marketing-seed/backup-<stamp>; MKT_PHONE=1 leaves out the
second Needs you question so the phone list shot shows the projects)
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timedelta, timezone

W = sys.argv[1]
DATA = os.path.join(W, '.sideboard', 'dev-app-data')
SEED = os.path.join(W, '.context', '.sideboard', 'marketing-seed')
MKT = os.path.join(SEED, 'mkt')
# The main checkout: the project the seeded workspaces belong to (must be a registered workspace).
REPO = os.path.dirname(subprocess.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                      cwd=W, check=True, capture_output=True, text=True).stdout.strip())
GLOBAL_DIR = os.path.join(DATA, 'global')
PR_BASE = 'https://github.com/sideboard-demo/sideboard/pull/'
# Demo names only: never the person's GitHub login or branch prefix in a public image.
ME = os.environ.get('MKT_LOGIN') or 'alex-dev'

now = datetime.now(timezone.utc)
def ts(m): return (now - timedelta(minutes=m)).isoformat().replace('+00:00', 'Z')
def ms(m): return int((now - timedelta(minutes=m)).timestamp() * 1000)

# Back up whatever is there, then start clean.
stamp = now.strftime('%Y%m%d-%H%M%S')
backup = os.path.join(SEED, f'backup-{stamp}')
os.makedirs(backup, exist_ok=True)
for name in ('threads', 'order.json', 'lead-agent.json', 'lead-memory'):
    src = os.path.join(DATA, name)
    if os.path.exists(src):
        shutil.move(src, os.path.join(backup, name))
os.makedirs(os.path.join(DATA, 'threads'), exist_ok=True)
os.makedirs(GLOBAL_DIR, exist_ok=True)

RELAY_BASE = """import { seal } from './seal';

export async function send(socket: WebSocket, text: string) {
  socket.send(seal(text));
}
"""
RELAY_FIXED = """import { seal } from './seal';
import { reconnect } from './reconnect';

export async function send(socket: WebSocket, text: string, desktop: string) {
  // A Mac that slept leaves the socket half-open; reconnect before sending.
  if (socket.readyState !== WebSocket.OPEN) {
    socket = await reconnect(desktop);
  }
  socket.send(seal(text));
}
"""

RELAY_TEST = """import { describe, expect, it } from 'vitest';
import { fakeRelay } from './test-relay';
import { send } from './relay-link';

describe('send after the Mac sleeps', () => {
  it('reconnects a half-open socket before sending', async () => {
    const relay = fakeRelay();
    const socket = await relay.connect('mac-1');
    await relay.sleep('mac-1', { minutes: 6 });
    await send(socket, 'hello', 'mac-1');
    expect(relay.delivered('mac-1')).toEqual(['hello']);
  });
});
"""

def git(cwd, *args):
    subprocess.run(['git', *args], cwd=cwd, check=True, capture_output=True)

def make_worktree(name, branch, dirty=False):
    path = os.path.join(MKT, name)
    if os.path.exists(path):
        shutil.rmtree(path)
    os.makedirs(os.path.join(path, 'packages/core/src/remote'))
    git(path, 'init', '-q', '-b', branch)
    with open(os.path.join(path, 'README.md'), 'w') as f:
        f.write('# sideboard\n')
    with open(os.path.join(path, 'packages/core/src/remote/relay-link.ts'), 'w') as f:
        f.write(RELAY_BASE)
    git(path, 'add', '-A')
    who = ['-c', 'user.name=Sideboard', '-c', 'user.email=demo@sideboard.build']
    git(path, *who, 'commit', '-qm', 'base')
    git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    if dirty:
        with open(os.path.join(path, 'packages/core/src/remote/relay-link.ts'), 'w') as f:
            f.write(RELAY_FIXED)
        with open(os.path.join(path, 'packages/core/src/remote/relay-link.test.ts'), 'w') as f:
            f.write(RELAY_TEST)
        git(path, 'add', '-A')
        git(path, *who, 'commit', '-qm', 'Reconnect before sending after the Mac sleeps')
        git(path, 'update-ref', f'refs/remotes/origin/{branch}', 'HEAD')
    return path

_ids = {}
def tid(key):
    if key not in _ids:
        _ids[key] = str(uuid.uuid5(uuid.NAMESPACE_URL, 'marketing-seed/' + key))
    return _ids[key]

def base(key, title, wt_path, branch, minutes_ago, **kw):
    t = {
        'id': tid(key), 'title': title, 'sourceType': 'branch', 'sourceRef': branch,
        'branchName': branch, 'worktreePath': wt_path, 'repoPath': REPO,
        'agent': 'claude', 'acpHarness': None, 'model': None, 'effort': 'high', 'fast': False,
        'planMode': False, 'sessionId': None, 'accountId': None, 'autonomy': 'full',
        'sourceIsFork': False, 'status': 'idle', 'agentBlock': None, 'queue': [],
        'parentThreadId': None, 'devPort': None, 'activeRuns': [], 'prUrl': None,
        'prTitle': None, 'prState': None, 'prIsDraft': False, 'prAuthorLogin': None,
        'prReviewerLogins': [], 'prReviewDecision': None, 'prMergeable': None,
        'prMergeStateStatus': None, 'prIsInMergeQueue': False, 'prLabels': [],
        'skipAutoArchiveOnMerge': True, 'cowboy': False, 'stackId': None, 'stackLayer': None,
        'userSetTitle': False, 'tags': [], 'createdAt': ts(minutes_ago + 30),
        'updatedAt': ts(minutes_ago), 'messages': [], 'attachments': [],
        'pendingTurnAttachments': [], 'queueAttachments': [], 'lastError': None,
        'agentPid': None, 'agentPidStartedAt': None,
    }
    t.update(kw)
    return t

def pr(number, title, state='OPEN', draft=False, decision=None, author=ME, **kw):
    out = {'prUrl': f'{PR_BASE}{number}', 'prTitle': title, 'prState': state, 'prIsDraft': draft,
           'prAuthorLogin': author, 'prReviewDecision': decision, 'prMergeable': 'MERGEABLE',
           'prMergeStateStatus': 'CLEAN' if state == 'OPEN' else None}
    out.update(kw)
    return out

_n = [0]
def tool(name, desc, inp=None, result=None, detail=None, status='done', minutes_ago=5, **extra):
    _n[0] += 1
    p = {'type': 'tool', 'id': f'toolu_mkt_{_n[0]:03d}', 'name': name, 'description': desc,
         'status': status, 'startedAt': ms(minutes_ago), 'updatedAt': ms(minutes_ago) + 900}
    if inp is not None: p['input'] = inp
    if detail is not None: p['detail'] = detail
    if result is not None: p['result'] = result if isinstance(result, str) else json.dumps(result)
    p.update(extra)
    return p
def text(s): return {'type': 'text', 'text': s}
def think(s): return {'type': 'thinking', 'text': s}
def user(s, m): return {'role': 'user', 'text': s, 'ts': ts(m)}
def agent(parts, m, dur=48000, tokens=(18400, 2100)):
    return {'role': 'agent', 'text': '\n\n'.join(p['text'] for p in parts if p['type'] == 'text'),
            'parts': parts, 'durationMs': dur, 'ts': ts(m),
            'usage': {'inputTokens': tokens[0], 'outputTokens': tokens[1], 'cacheReadTokens': 52000}}
def edit(path, minutes_ago, add, rem):
    return tool('Edit', f'Edit {os.path.basename(path)}', {'file_path': path}, detail=path, result='ok',
                minutes_ago=minutes_ago, filePath=path, additions=add, deletions=rem)
def read(path, minutes_ago, lines):
    return tool('Read', f'Read {os.path.basename(path)}', {'file_path': path}, detail=path,
                result=f'{lines} lines', minutes_ago=minutes_ago, filePath=path)
def bash(cmd, desc, out, minutes_ago):
    return tool('Bash', desc, {'command': cmd}, detail=cmd, result=out, minutes_ago=minutes_ago)

def simple(key, title, wt, branch, m, ag, ask, reply, **kw):
    t = base(key, title, wt, branch, m, agent=ag, **kw)
    t['messages'] = [user(ask, m + 20), agent([text(reply)], m, dur=40000)]
    return t

threads = []

# --- New ---------------------------------------------------------------
wt = make_worktree('command-palette', 'alex/command-palette')
threads.append(simple('palette', 'Command palette', wt, 'alex/command-palette', 250, 'claude',
    'Add a ⌘K palette that jumps to any workspace or chat.',
    'Open workspaces come first, then recent chats, then commands. ⌘K opens it from any view.',
    tags=['desktop'], userSetTitle=True))
threads.append(simple('recents', 'Rank recents', wt, 'alex/command-palette', 190, 'codex',
    'Rank the recent chats in the palette by when you last opened them.',
    'A merged workspace drops below open ones even if you opened it more recently.',
    tags=['desktop']))

wt = make_worktree('board-filter', 'alex/board-filter')
threads.append(simple('filter', 'Mine versus Reviewing', wt, 'alex/board-filter', 420, 'cursor',
    'Let me filter the sidebar to my own pull requests or the ones I am reviewing.',
    'No pull request yet. The filter lives in the sidebar View menu next to Sort.', userSetTitle=True))

# --- Draft -------------------------------------------------------------
wt = make_worktree('phone-pairing', 'alex/phone-pairing')
p = pr(479, 'Pair a phone from Settings → Remote', draft=True)
QR_ASK = [{
    'header': 'Fallback',
    'question': 'Show the pairing line under the QR?',
    'multiSelect': False,
    'options': [
        {'label': 'Show it (Recommended)', 'description': 'One line to paste when the camera cannot scan.'},
        {'label': 'Hide it', 'description': 'QR only; the line is behind a Copy button.'},
    ],
}]
qr = simple('qr', 'Pairing QR', wt, 'alex/phone-pairing', 300, 'codex',
    'Show a QR code in Settings → Remote that the phone scans to pair.',
    'The QR is the pairing line. The relay never sees the Mac key. Draft is up for a look before review.',
    tags=['phone'], **p)
# The phone list shot wants one Needs you card; MKT_PHONE=1 leaves this question out.
if not os.environ.get('MKT_PHONE'):
  qr['agentBlock'] = {'reason': 'Show the pairing line under the QR?', 'source': 'ask_user', 'at': ts(12),
                      'questions': QR_ASK, 'onScreen': True, 'questionSignature': 'mkt-pairing-line'}
  qr['messages'][-1]['parts'].append(tool('mcp__sideboard__ask_user', 'sideboard · ask_user', {'questions': QR_ASK},
    detail='{"questions":[{"header":"Fallback"…', result={'ok': True, 'questions': QR_ASK}, minutes_ago=12))
threads.append(qr)
threads.append(simple('pairing_copy', 'Settings copy', wt, 'alex/phone-pairing', 260, 'claude',
    'Tighten the Remote settings copy.',
    'Under the code: paste the line if the camera cannot scan it. One sentence, no jargon.',
    tags=['phone'], **p))

wt = make_worktree('remote-docs', 'alex/remote-docs')
threads.append(simple('remote_docs', 'Remote docs', wt, 'alex/remote-docs', 560, 'opencode',
    'Document the phone remote for the docs site.',
    'Draft is up. It covers the QR, the relay, and what stays on the Mac.',
    **pr(477, 'Document the phone remote', draft=True)))

# --- Review ------------------------------------------------------------
wt = make_worktree('api-auth', 'alex/api-auth', dirty=True)
api_pr = pr(482, 'Reconnect the phone after the Mac sleeps', decision='REVIEW_REQUIRED',
            prChecksFailed=True, prMergeStateStatus='UNSTABLE')
TIMELINE_HTML = """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:22px;background:#141414;color:#ececec;font:13px/1.55 -apple-system,system-ui,sans-serif}
h1{font-size:15px;margin:0 0 4px}p.lead{color:#9b9b9b;margin:0 0 18px}
.step{display:grid;grid-template-columns:64px 1fr;gap:12px;padding:10px 0;border-top:1px solid #262628}
.t{color:#6b6b6b;font:12px ui-monospace,Menlo,monospace}.b{font-weight:600}.d{color:#9b9b9b}
.bad .b{color:#f87171}.good .b{color:#4ade80}
code{font:12px ui-monospace,Menlo,monospace;background:#1f1f21;border-radius:4px;padding:1px 5px}
</style></head><body>
<h1>Dropped send after the Mac sleeps</h1>
<p class="lead">What happens to a phone message when the Mac wakes up.</p>
<div class="step"><span class="t">00:00</span><div><div class="b">Mac sleeps</div><div class="d">The relay keeps the phone socket open.</div></div></div>
<div class="step"><span class="t">06:12</span><div><div class="b">Phone sends</div><div class="d"><code>socket.send()</code> succeeds locally.</div></div></div>
<div class="step bad"><span class="t">06:12</span><div><div class="b">Message is lost</div><div class="d">The socket is half-open: no error, no delivery.</div></div></div>
<div class="step good"><span class="t">fix</span><div><div class="b">Reconnect first</div><div class="d">Check <code>readyState</code> and reconnect before sending.</div></div></div>
</body></html>"""
socket = base('socket', 'Reconnect the socket', wt, 'alex/api-auth', 35, tags=['phone'], **api_pr)
socket['messages'] = [
    user('Check the failing CI on api-auth. The phone dropped while the Mac slept.', 70),
    agent([
        think('The relay keeps the phone socket open while the Mac sleeps, so send() never throws. The message just disappears.'),
        bash('gh pr checks 482', 'Read the failing check', 'relay reconnect  fail  2m14s\nunit tests       pass  1m02s\ntypecheck        pass    48s', 68),
        read('packages/core/src/remote/relay-link.ts', 66, 188),
        read('packages/core/src/remote/relay-link.test.ts', 65, 240),
        edit('packages/core/src/remote/relay-link.ts', 60, 6, 1),
        edit('packages/core/src/remote/relay-link.test.ts', 58, 31, 0),
        bash('pnpm --filter @sideboard-ai/core test relay-link', 'Run the relay tests', ' Test Files  1 passed (1)\n      Tests  14 passed (14)', 55),
        tool('mcp__sideboard__present_artifact', 'Present Dropped send after the Mac sleeps',
             {'type': 'html', 'title': 'Dropped send after the Mac sleeps', 'artifact_id': 'reconnect-timeline', 'content': TIMELINE_HTML},
             detail='{"type":"html","title":"Dropped send after the Mac sleeps"…',
             result={'ok': True, 'artifact_id': 'reconnect-timeline', 'title': 'Dropped send after the Mac sleeps', 'type': 'html'}, minutes_ago=54),
        text("""CI failed in **relay reconnect**. The next message never lands because the socket is left half-open after the Mac sleeps.

```ts
if (socket.readyState !== WebSocket.OPEN) {
  socket = await reconnect(desktop);
}
socket.send(seal(text));
```

The new test sleeps the relay for six minutes and sends once. It passes locally (14 tests). I put the timeline in the side column."""),
    ], 50, dur=262000, tokens=(52000, 4800)),
    user('Push it and watch the check.', 40),
    agent([
        text('Pushed. The relay check still fails on CI: the runner has no network sleep, so the test times out instead of reconnecting. Local is green.'),
    ], 35, dur=95000, tokens=(21000, 1200)),
]
threads.append(socket)
threads.append(simple('replay', 'Replay a dropped send', wt, 'alex/api-auth', 240, 'codex',
    'If a send is lost anyway, replay it once the socket is back.',
    'That frame lands once. A second replay is dropped by its sequence number.',
    tags=['phone'], **api_pr))
half = simple('half_open', 'Half-open socket', wt, 'alex/api-auth', 30, 'cursor',
    'Find out why the relay check is still red on CI.',
    'Local is green. The check on the runner times out before the reconnect fires.',
    tags=['phone'], **api_pr)
half['agentBlock'] = {'reason': 'CI is still red', 'source': 'reported', 'at': ts(30), 'onScreen': True}
threads.append(half)

wt = make_worktree('diff-scroll', 'jordan/diff-scroll')
threads.append(simple('diff_scroll', 'Keep the diff on screen', wt, 'jordan/diff-scroll', 260, 'claude',
    'Review: the diff jumps to the top when a file reloads.',
    'Scroll stays put. A reload keeps the line you were reading in view.',
    **pr(474, 'Keep the diff scroll position on reload', author='jordan-k',
         prReviewerLogins=[ME], decision='REVIEW_REQUIRED')))

# --- Approved ----------------------------------------------------------
wt = make_worktree('keyboard', 'alex/keyboard-shortcuts')
threads.append(simple('keys', 'Keyboard shortcuts', wt, 'alex/keyboard-shortcuts', 360, 'claude',
    'Add j and k to move between chats in a workspace.',
    'Approved. j and k move on the Board and in the sidebar; Enter opens.',
    **pr(471, 'j/k navigation for chats', decision='APPROVED')))

# --- Merged ------------------------------------------------------------
wt = make_worktree('fleet-status', 'alex/fleet-status')
threads.append(simple('fleet', 'Needs you', wt, 'alex/fleet-status', 1380, 'claude',
    'Put chats that are waiting on me at the top of the list.',
    'Merged. A chat waiting on you now sits at the top of the desktop list, with a count in the sidebar.',
    **pr(468, 'Show Needs you in the sidebar', state='MERGED')))
wt = make_worktree('quiet-hours', 'alex/quiet-hours')
threads.append(simple('quiet', 'Quiet hours', wt, 'alex/quiet-hours', 2900, 'cursor',
    'Hold phone alerts overnight.',
    'Merged. A schedule can hold alerts until morning; Needs you still collects them.',
    **pr(465, 'Quiet hours for phone alerts', state='MERGED')))

# --- Orchestration -----------------------------------------------------
ASK = [{
    'header': 'Ship it?',
    'question': 'Ship the reconnect fix?',
    'multiSelect': False,
    'options': [
        {'label': 'Patch and rerun CI', 'description': 'Push the reconnect guard and watch the check'},
        {'label': 'Leave it red', 'description': 'Stop this turn and keep the branch as it is'},
    ],
}]
orch = base('orch', 'Phone', GLOBAL_DIR, 'global', 5, sourceType='orchestration',
            sourceRef='Keep the phone connected through sleep',
            repoPath='__global__',
            agentBlock={'reason': 'Ship the reconnect fix?', 'source': 'ask_user', 'at': ts(5),
                        'questions': ASK, 'onScreen': True, 'questionSignature': 'mkt-ship-reconnect'})
orch['messages'] = [
    user('The api-auth check is still red after the reconnect patch.', 9),
    agent([
        tool('mcp__sideboard__get_chat', 'sideboard · get_chat', {'id': tid('half_open')}, detail='Half-open socket',
             result={'title': 'Half-open socket', 'status': 'idle'}, minutes_ago=8),
        text('The new test passes locally. CI is waiting on whether this should ship tonight.'),
        tool('mcp__sideboard__ask_user', 'sideboard · ask_user', {'questions': ASK},
             detail='{"questions":[{"header":"Ship it?"…', result={'ok': True, 'questions': ASK}, minutes_ago=5),
    ], 5, dur=36000, tokens=(16000, 900)),
]
threads.append(orch)

# --- Org chart ---------------------------------------------------------
# Phone (above) and Desktop are top-level orchestrators; Phone docs reports to
# Phone (create_orchestrator stamps subOrchestrator). Each workspace's chats
# point at the orchestrator that owns it. Jordan's review stays unowned.
docs = base('orch_docs', 'Phone docs', GLOBAL_DIR, 'global', 45, sourceType='orchestration',
            sourceRef='Docs and alerts for the phone remote', repoPath='__global__', agent='codex',
            parentThreadId=tid('orch'), subOrchestrator=True)
docs['messages'] = [
    user('Write the phone remote docs and hold alerts overnight.', 120),
    agent([text('Remote docs is a draft PR. Quiet hours merged. I will report back when the docs are ready for review.')], 45, dur=30000),
]
threads.append(docs)
desk = base('orch_desk', 'Desktop', GLOBAL_DIR, 'global', 20, sourceType='orchestration',
            sourceRef='Palette, sidebar filter, and j/k this week', repoPath='__global__')
desk['messages'] = [
    user('Get the palette, the sidebar filter, and the j/k shortcuts in this week.', 400),
    agent([text('Three workspaces: the palette is ranking recents now, the filter has no PR yet, and j/k is approved.')], 20, dur=42000),
]
threads.append(desk)
# --- The Lead ----------------------------------------------------------
# The person's standing lead (lead-agent.json names its chat). Phone and Desktop
# are its sub-orchestrators, so the org chart starts at the Lead.
LEAD_ROLE = ('Run my Sideboard work. Plan it, split it across orchestrators, and check every '
             'result against CI and the code before it reaches me. Bring me only the decisions, '
             'with proof. Ask before any merge, post, or deploy.')
LEAD_MEMORY = ('- Phone fixes ship only after CI is green.\n'
               '- UI changes: approve from Proof on the phone.\n'
               '- Desktop shortcuts are this week\'s priority.\n')
lead = base('lead', 'Lead', GLOBAL_DIR, 'global', 3, sourceType='orchestration',
            sourceRef='Lead', repoPath='__global__', createdAt=ts(900), userSetTitle=True)
lead['messages'] = [
    user('Keep the phone connected through sleep, and get the desktop shortcuts in this week.', 480),
    agent([
        tool('mcp__sideboard__set_plan', 'sideboard · set_plan', {'title': 'Phone through sleep, desktop shortcuts'},
             detail='Phone through sleep, desktop shortcuts', result={'ok': True, 'steps': 5}, minutes_ago=478),
        tool('mcp__sideboard__create_orchestrator', 'sideboard · create_orchestrator', {'title': 'Phone'},
             detail='Phone', result={'ok': True, 'title': 'Phone'}, minutes_ago=477),
        tool('mcp__sideboard__create_orchestrator', 'sideboard · create_orchestrator', {'title': 'Desktop'},
             detail='Desktop', result={'ok': True, 'title': 'Desktop'}, minutes_ago=476),
        text('Two orchestrators under me. Phone takes the reconnect fix and pairing. Desktop takes the palette, '
             'the sidebar filter, and j/k. I check each result before it reaches you.'),
    ], 476, dur=52000),
    user('Brief me: what shipped, what is running, and what needs me.', 6),
    agent([
        tool('mcp__sideboard__list_org', 'sideboard · list_org', {}, detail='3 orchestrators · 9 workspaces',
             result={'orchestrators': 3, 'workspaces': 9}, minutes_ago=5),
        tool('mcp__sideboard__get_turn_result', 'sideboard · get_turn_result', {'id': tid('socket')},
             detail='Reconnect the socket', result={'status': 'idle'}, minutes_ago=5),
        tool('mcp__sideboard__request_review', 'sideboard · request_review', {'id': tid('socket')},
             detail='Reconnect the socket · Codex reviews', result={'ok': True}, minutes_ago=4),
        text('**Checked**\n\n'
             '- **j/k shortcuts**: CI green, review approved. The merge waits on you (dial: ask).\n'
             '- **Reconnect the socket**: the new test passes. Codex raised 2 findings; 1 held up against '
             'the code and went back to the worker.\n'
             '- **Quiet hours**: merged.\n\n'
             '**Running**\n\n'
             '- **Rank recents**, under Desktop.\n\n'
             '**Needs you**\n\n'
             '- Phone asks whether to ship the reconnect fix tonight.'),
    ], 3, dur=61000, tokens=(24000, 1400)),
]
threads.append(lead)
for t in (orch, desk):
    t['parentThreadId'] = tid('lead')
    t['subOrchestrator'] = True

OWNER = {
    'socket': 'orch', 'replay': 'orch', 'half_open': 'orch', 'qr': 'orch', 'pairing_copy': 'orch',
    'remote_docs': 'orch_docs', 'quiet': 'orch_docs',
    'palette': 'orch_desk', 'recents': 'orch_desk', 'filter': 'orch_desk', 'keys': 'orch_desk', 'fleet': 'orch_desk',
}
by_id = {t['id']: t for t in threads}
for key, owner in OWNER.items():
    by_id[tid(key)]['parentThreadId'] = tid(owner)

# One running chat, so the board and the chart show a live agent. A detached
# `sleep` stands in as its agentPid, so reconcile does not reclaim it and no
# agent starts. Kill it when the shots are done (pid printed as `keeper`).
keeper = subprocess.Popen(['/bin/sleep', '86400'], start_new_session=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
lstart = subprocess.run(['ps', '-o', 'lstart=', '-p', str(keeper.pid)], capture_output=True, text=True).stdout.strip()
recents = by_id[tid('recents')]
recents.update(status='running', agentPid=keeper.pid, agentPidStartedAt=lstart or None, updatedAt=ts(1))
recents['messages'].append(user('Use the open time from the sidebar, not the last message.', 2))

for t in threads:
    with open(os.path.join(DATA, 'threads', t['id'] + '.json'), 'w') as f:
        json.dump(t, f, indent=2)
with open(os.path.join(DATA, 'order.json'), 'w') as f:
    json.dump({'plans': [], 'edges': [], 'marks': []}, f, indent=2)
with open(os.path.join(DATA, 'lead-agent.json'), 'w') as f:
    json.dump({'leads': {'default': {'threadId': tid('lead'), 'role': LEAD_ROLE}}}, f, indent=2)
os.makedirs(os.path.join(DATA, 'lead-memory'), exist_ok=True)
with open(os.path.join(DATA, 'lead-memory', 'default.md'), 'w') as f:
    f.write(LEAD_MEMORY)
print(json.dumps({'threads': len(threads), 'backup': backup, 'socket': tid('socket'), 'orch': tid('orch'), 'lead': tid('lead'), 'keeper': keeper.pid}))
