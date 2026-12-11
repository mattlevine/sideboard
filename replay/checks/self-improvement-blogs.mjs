// Pass check for replay task self-improvement-blogs (PR #529).
// The skill must read claude.dev/blog: a Blogs section between X and Local
// history, a "Read on blogs" report bullet, and blogs named in the
// description and the opening paragraph.
import { readFileSync } from 'node:fs';

const path = '.claude/skills/self-improvement/SKILL.md';
const text = readFileSync(path, 'utf8');
const failures = [];
const expect = (ok, message) => {
  if (!ok) failures.push(message);
};

const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
const description = /description:[\s\S]*/.exec(front)?.[0] ?? '';
expect(/blog/i.test(description), 'the frontmatter description does not mention blogs');

const body = text.slice(text.indexOf('# Self-improvement'));
const opening = body.split(/\n\s*\n/)[1] ?? '';
expect(/blog/i.test(opening), 'the opening paragraph does not mention blogs');

const headings = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
const blogs = headings.findIndex((h) => /^blogs?\b/i.test(h));
const x = headings.indexOf('X');
const local = headings.indexOf('Local history');
expect(blogs !== -1, 'there is no "## Blogs" section');
expect(blogs === -1 || (x !== -1 && blogs > x), 'the Blogs section is not after "## X"');
expect(blogs === -1 || (local !== -1 && blogs < local), 'the Blogs section is not before "## Local history"');

if (blogs !== -1) {
  const start = text.indexOf(`## ${headings[blogs]}`);
  const next = text.indexOf('\n## ', start + 3);
  const section = text.slice(start, next === -1 ? undefined : next);
  expect(/claude\.dev\/blog/.test(section), 'the Blogs section does not list claude.dev/blog');
}

const report = /^## Report$([\s\S]*?)^## /m.exec(text)?.[1] ?? '';
expect(/^- \*\*Read on blogs\b/im.test(report), 'the Report section has no "Read on blogs" bullet');

for (const name of ['When', 'Read first', 'Agents and CLIs', 'X', 'Local history', 'Judge', 'Report', 'Queue']) {
  expect(headings.includes(name), `the "## ${name}" section is missing`);
}

if (failures.length) {
  console.error(failures.map((f) => `FAIL: ${f}`).join('\n'));
  process.exit(1);
}
console.log('PASS: the skill reads claude.dev/blog');
