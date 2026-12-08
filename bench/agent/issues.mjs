// The GitHub issue a task's commit fixes, for prompting with the reporter's words instead of the
// commit message (`ab.mjs --prompt issue`). Needs network; uses GITHUB_TOKEN or `gh auth token`
// when available (unauthenticated GitHub allows 60 requests an hour).
import { execFileSync } from 'node:child_process';

const FIXES = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s*:?\s*#(\d+)/gi;

/** Issue numbers a text says it fixes, and pull-request numbers in "(#123)" form. */
export function issueRefs(text) {
  const fixes = [...new Set([...String(text).matchAll(FIXES)].map((m) => Number(m[1])))];
  const prs = [...new Set([...String(text).matchAll(/\(#(\d+)\)/g)].map((m) => Number(m[1])))].filter((n) => !fixes.includes(n));
  return { fixes, prs };
}

/** Issue text as a prompt: title and body, without HTML comments, images or template boilerplate. */
export function issuePrompt({ title, body }) {
  const b = String(body || '').replace(/<!--[\s\S]*?-->/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return `${title}\n\n${b}`.slice(0, 6000).trim();
}

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try { return execFileSync('gh', ['auth', 'token'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; }
}

export async function githubGet(slug, n) {
  const t = token();
  const r = await fetch(`https://api.github.com/repos/${slug}/issues/${n}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'ctx-holder-ab', ...(t ? { authorization: `Bearer ${t}` } : {}) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub ${r.status} for ${slug}#${n}`);
  return r.json();
}

/**
 * The issue behind a commit: one it says it fixes, or one its pull request says it fixes.
 * `get(slug, n)` returns GitHub's issue JSON (pull requests come back with a pull_request field).
 */
export async function issueFor(slug, message, get = githubGet) {
  const { fixes, prs } = issueRefs(message);
  const viaPr = async (pr) => { for (const n of issueRefs(pr.body || '').fixes) { const i = await get(slug, n); if (i && !i.pull_request) return i; } return null; };
  for (const n of fixes) {
    const i = await get(slug, n);
    if (!i) continue;
    if (!i.pull_request) return { number: i.number, title: i.title, body: i.body || '' };
    const j = await viaPr(i); if (j) return { number: j.number, title: j.title, body: j.body || '' };
  }
  for (const n of prs) {
    const pr = await get(slug, n);
    const j = pr && (await viaPr(pr)); if (j) return { number: j.number, title: j.title, body: j.body || '' };
  }
  return null;
}
