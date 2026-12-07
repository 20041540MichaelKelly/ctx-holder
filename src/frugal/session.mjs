// A FrugalContext for the current project that also searches the other repos this
// Claude Code session works in (see src/repos.mjs).
import { resolve } from 'node:path';
import { FrugalContext } from './index.mjs';
import { discoverRepos, repoPrefix, gitRoot } from '../repos.mjs';

export function projectContext(project, opts = {}) {
  return new FrugalContext(project, {
    ...opts,
    extraRepos: () => discoverRepos(project).map((r) => ({ root: r.root, prefix: repoPrefix(project, r.root) })),
  });
}

/** The `repos` argument of context_for: paths -> [{root, prefix}]; [] means this repo only. */
export function reposArg(project, list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const p of list) {
    const root = gitRoot(resolve(project, String(p)));
    if (root && root !== project && !out.some((x) => x.root === root)) out.push({ root, prefix: repoPrefix(project, root) });
  }
  return out;
}
