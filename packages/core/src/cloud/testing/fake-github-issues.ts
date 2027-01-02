import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The issue, label and attachment calls of the fake GitHub (fake-github.ts),
 * shaped as REST answers them. An attachment is served to an installation
 * token or refused as GitHub refuses one to anything but a browser.
 */

export type FakeIssue = { number: number; repo: string; title: string; body: string; state: 'open' | 'closed'; labels: string[]; assignees: string[]; pull?: boolean; comments: { id: number; body: string; by: string; at: string }[] };

export type FakeFile = { bytes: Buffer; type: string; name?: string; private?: boolean; redirectTo?: string };

export function fakeIssues() {
  const issues: FakeIssue[] = [];
  const labels = ['bug', 'docs'];
  /** By path: `/user-attachments/assets/…`, or `/_host/<host>/…` for a storage host. */
  const files = new Map<string, FakeFile>();
  /** `readsFailAfterWrite`: once a change has landed, every later issue read is a 502. */
  const faults = { readsFailAfterWrite: false, wrote: false };
  let next = 100;
  const at = '2026-12-01T00:00:00Z';

  const add = (input: Partial<FakeIssue> & { title: string; repo?: string }): FakeIssue => {
    const issue: FakeIssue = { number: ++next, repo: 'owner/repo', body: '', state: 'open', labels: [], assignees: [], comments: [], ...input };
    issues.push(issue);
    return issue;
  };
  const urlOf = (i: FakeIssue) => `https://github.com/${i.repo}/${i.pull ? 'pull' : 'issues'}/${i.number}`;
  const view = (i: FakeIssue) => ({
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    html_url: urlOf(i),
    repository_url: `https://api.github.com/repos/${i.repo}`,
    labels: i.labels.map((name) => ({ name })),
    assignees: i.assignees.map((login) => ({ login })),
    created_at: at,
    updated_at: at,
    ...(i.pull ? { pull_request: {} } : {}),
  });
  const commentView = (i: FakeIssue, c: FakeIssue['comments'][number]) => ({ id: c.id, node_id: `IC_${c.id}`, body: c.body, html_url: `${urlOf(i)}#issuecomment-${c.id}`, issue_url: `https://api.github.com/repos/${i.repo}/issues/${i.number}`, created_at: c.at, updated_at: c.at, user: { login: c.by } });

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  /** True once it has answered. `holds`: the repository of the caller's installation token. */
  const handle = (req: IncomingMessage, res: ServerResponse, url: URL, raw: string, holds: string | null): boolean => {
    const file = files.get(url.pathname);
    if (file) {
      if (file.redirectTo) {
        res.writeHead(302, { location: file.redirectTo });
        res.end();
      } else if (file.private) send(res, 404, { message: 'Not Found' });
      else {
        res.writeHead(200, { 'content-type': file.type, 'content-length': file.bytes.length, ...(file.name ? { 'content-disposition': `attachment; filename="${file.name}"` } : {}) });
        res.end(file.bytes);
      }
      return true;
    }
    if (url.pathname === '/search/issues') {
      const q = url.searchParams.get('q') ?? '';
      const repo = /repo:(\S+)/.exec(q)?.[1];
      const who = /(?:^| )assignee:(\S+)/.exec(q)?.[1];
      const words = q.split(' ').filter((w) => !w.includes(':'));
      const items = issues.filter((i) => i.repo === repo && holds === repo && !i.pull && i.state === 'open' && (!who || i.assignees.includes(who)) && words.every((w) => i.title.includes(w))).map(view);
      send(res, 200, { total_count: items.length, items });
      return true;
    }
    const m = /^\/repos\/([^/]+\/[^/]+)\/(issues|labels)(?:\/(\d+|comments))?(\/comments)?$/.exec(url.pathname);
    if (!m) return false;
    const [, repo, kind, which, comments] = m;
    if (holds !== repo) {
      send(res, 404, { message: 'Not Found' });
      return true;
    }
    if (req.method !== 'GET') faults.wrote = true;
    else if (faults.readsFailAfterWrite && faults.wrote) {
      send(res, 502, { message: 'Server Error' });
      return true;
    }
    const here = issues.filter((i) => i.repo === repo);
    const paged = <T>(items: T[]): T[] => {
      const size = Number(url.searchParams.get('per_page') ?? 30);
      const from = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      return items.slice(from, from + size);
    };
    const body = () => JSON.parse(raw) as { title?: string; body?: string; state?: 'open' | 'closed'; labels?: string[] };
    if (kind === 'labels') send(res, 200, labels.map((name) => ({ name })));
    else if (which === 'comments') send(res, 200, paged(here.flatMap((i) => i.comments.map((c) => commentView(i, c)))));
    else if (which === undefined && req.method === 'GET') {
      const who = url.searchParams.get('assignee');
      send(res, 200, here.filter((i) => i.state === 'open' && (!who || (who === 'none' ? i.assignees.length === 0 : i.assignees.includes(who)))).map(view));
    } else if (which === undefined) send(res, 201, view(add({ repo: repo!, title: body().title!, body: body().body ?? '' })));
    else {
      const issue = here.find((i) => i.number === Number(which));
      if (!issue) send(res, 404, { message: 'Not Found' });
      else if (comments && req.method === 'GET') send(res, 200, paged(issue.comments).map((c) => commentView(issue, c)));
      else if (comments) {
        const comment = { id: ++next, body: body().body!, by: 'sideboard-cloud-test[bot]', at };
        issue.comments.push(comment);
        send(res, 201, commentView(issue, comment));
      } else {
        if (req.method === 'PATCH') Object.assign(issue, body());
        send(res, 200, view(issue));
      }
    }
    return true;
  };

  return { issues, files, faults, add, handle };
}
